using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Threading;
using System.Threading.Tasks;

// TS6_SPLIT_PIPELINE_V1: separate live capture and network remux.
namespace TS6Live;
internal sealed class TS6TlsPublisher : IAsyncDisposable
{
    // Publisher destination is supplied by the validated server settings.
    readonly CancellationTokenSource cts = new();
    readonly TcpClient remote;
    private TS6TlsPublisher(IPAddress localAddress){
        remote = new TcpClient(new IPEndPoint(localAddress,0)) { NoDelay=true };
    }
    readonly TcpListener listener = new(IPAddress.Loopback, 0);
    readonly TcpListener captureListener = new(IPAddress.Loopback, 0);
    SslStream? tls;
    Task? relay, capturePipe;
    Process? child, captureChild;
    string token = "";
    LiveQuality? quality;
    Action<string> log = _ => {};
    readonly TaskCompletionSource<bool> videoFormat = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public async Task WaitForVideoFormatAsync(CancellationToken ct) { if (!await videoFormat.Task.WaitAsync(TimeSpan.FromSeconds(12),ct)) throw new InvalidOperationException("AusgabeauflÃ¶sung stimmt nicht mit dem reservierten Profil Ã¼berein. Bitte Bildschirme aktualisieren und erneut starten."); }
    public bool Running => child is {HasExited:false} && captureChild is {HasExited:false} && capturePipe?.IsCompleted == false && relay?.IsCompleted == false;

    public static async Task<TS6TlsPublisher> StartAsync(LiveNetworkRoute route, string token, int screen, bool audio, bool cursor, LiveQuality quality, bool scale, Action<string> log, long hwnd=0, int pid=0, string encoder="h264_nvenc", bool wgcMonitor=false, bool processAudio=false, int gainDb=6)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(token, "^[a-f0-9]{64}$"))
            throw new InvalidOperationException("Invalid publisher token");
        var endpoint=route.GetEndpoint(); var p = new TS6TlsPublisher(endpoint.Local) { token = token, log = log, quality = quality };
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            await p.remote.ConnectAsync(endpoint.Remote,route.Settings.RtmpsPort,timeout.Token);
            p.tls = new SslStream(p.remote.GetStream(), false);
            await p.tls.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
            {
                TargetHost = route.Settings.Host,
                EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
                CertificateRevocationCheckMode = X509RevocationMode.Online
            }, timeout.Token);
            log("Publisher TLS: " + p.tls.SslProtocol + " | " + (endpoint.Local.AddressFamily==AddressFamily.InterNetwork?"IPv4":"IPv6") + " (HTTPS/RTMPS)");
            p.listener.Start(1);
            int port = ((IPEndPoint)p.listener.LocalEndpoint).Port;
            string root = AppContext.BaseDirectory;
            string ffmpeg = Path.Combine(root,"ffmpeg.exe");
            string worker = Path.Combine(root,"worker","TS6LiveCapture.exe");
            if (!File.Exists(ffmpeg) || !File.Exists(worker)) throw new FileNotFoundException("FFmpeg oder Capture-Worker fehlt.");
            var psi = new ProcessStartInfo(ffmpeg)
            {
                UseShellExecute = false, WorkingDirectory = root,
                RedirectStandardOutput = true, RedirectStandardError = true,
                RedirectStandardInput = true, CreateNoWindow = true
            };
            p.captureListener.Start(1);
            foreach(var a in new[] {"-hide_banner","-nostdin","-stats","-f","flv","-probesize","65536","-analyzeduration","500000","-i","pipe:0"}) psi.ArgumentList.Add(a);
            foreach (var a in new[] {"-map","0:v:0","-map","0:a:0","-c","copy","-tcp_nodelay","1","-flvflags","no_duration_filesize","-f","flv",$"rtmp://127.0.0.1:{port}/test?token={token}"}) psi.ArgumentList.Add(a);
            p.relay = p.RelayAsync();
            p.child = p.StartProcess(psi,"Sender");
            int capturePort = ((IPEndPoint)p.captureListener.LocalEndpoint).Port;
            p.capturePipe = p.PipeCaptureAsync(p.child.StandardInput.BaseStream);
            var cap = new ProcessStartInfo(worker)
            {
                UseShellExecute=false, WorkingDirectory=root,
                RedirectStandardOutput=true, RedirectStandardError=true, CreateNoWindow=true
            };
            foreach(var a in new[] {screen.ToString(),capturePort.ToString(),audio.ToString(),cursor.ToString(),ffmpeg,quality.Width.ToString(),quality.Height.ToString(),quality.Framerate.ToString(),quality.BitrateKbps.ToString(),scale.ToString(),hwnd.ToString(System.Globalization.CultureInfo.InvariantCulture),pid.ToString(System.Globalization.CultureInfo.InvariantCulture),encoder,wgcMonitor.ToString(),processAudio.ToString(),gainDb.ToString(System.Globalization.CultureInfo.InvariantCulture)}) cap.ArgumentList.Add(a);
            p.captureChild = p.StartProcess(cap,"Encoder");
            return p;
        }
        catch { await p.DisposeAsync(); throw; }
    }

    Process StartProcess(ProcessStartInfo psi,string label)
    {
        // TS6_UTF8_V095
        if (psi.RedirectStandardOutput) psi.StandardOutputEncoding = System.Text.Encoding.UTF8;
        if (psi.RedirectStandardError) psi.StandardErrorEncoding = System.Text.Encoding.UTF8;

        var proc = new Process { StartInfo = psi };
        proc.OutputDataReceived += (_,e) => Log(label,e.Data);
        proc.ErrorDataReceived += (_,e) => Log(label,e.Data);
        try
        {
            if (!proc.Start()) throw new InvalidOperationException(label + " process did not start");
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            return proc;
        }
        catch { try { if (!proc.HasExited) proc.Kill(true); } catch { } proc.Dispose(); throw; }
    }

    void Log(string label,string? line)
    {
        if (label == "Sender" && quality!=null && line != null && line.Contains("Stream #0:0: Video:") && line.Contains("h264"))
            videoFormat.TrySetResult(System.Text.RegularExpressions.Regex.IsMatch(line, $@"\b{quality.Width}x{quality.Height}\b"));
        if (!string.IsNullOrEmpty(line)) log("["+label+"] " + line.Replace(token,"[REDACTED]"));
    }

    async Task PipeCaptureAsync(Stream input)
    {
        try
        {
            using var local = await captureListener.AcceptTcpClientAsync(cts.Token);
            captureListener.Stop();
            local.NoDelay = true;
            using var stream = local.GetStream();
            // Bounded by OS socket/pipe buffers: no unbounded video queue.
            await stream.CopyToAsync(input, 65536, cts.Token);
        }
        finally { input.Dispose(); }
    }

    async Task RelayAsync()
    {
        using var local = await listener.AcceptTcpClientAsync(cts.Token);
        listener.Stop();
        local.NoDelay = true;
        using var stream = local.GetStream();
        var up = stream.CopyToAsync(tls!, 32768, cts.Token);
        var down = tls!.CopyToAsync(stream, 32768, cts.Token);
        await Task.WhenAny(up, down);
        cts.Cancel();
        local.Close();
        remote.Close();
        try { await Task.WhenAll(up, down); } catch (Exception) when (cts.IsCancellationRequested) { }
    }

    public static async Task<HttpResponseMessage> WaitForStartAsync(Func<Task<HttpResponseMessage>> start, TS6TlsPublisher publisher)
    {
        var deadline = Stopwatch.StartNew();
        while (true)
        {
            if (publisher.child == null || publisher.child.HasExited || publisher.captureChild?.HasExited == true || publisher.capturePipe?.IsCompleted == true || publisher.relay?.IsCompleted == true)
                throw new InvalidOperationException("Encoder, sender or TLS connection ended before start.");
            var r = await start();
            if ((int)r.StatusCode != 409 || deadline.Elapsed > TimeSpan.FromSeconds(12)) return r;
            string body = await r.Content.ReadAsStringAsync();
            if (!body.Contains("Authenticated RTMPS publisher not ready",StringComparison.Ordinal)) return r;
            r.Dispose();
            await Task.Delay(750);
        }
    }

    static async Task StopProcessAsync(Process? proc)
    {
        if (proc == null) return;
        try
        {
            if (!proc.HasExited) { proc.Kill(entireProcessTree:true); await proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); }
        }
        catch (Exception) { }
        finally { proc.Dispose(); }
    }

    public async ValueTask DisposeAsync()
    {
        cts.Cancel();
        listener.Stop();
        captureListener.Stop();
        remote.Dispose();
        await StopProcessAsync(captureChild);
        await StopProcessAsync(child);
        if (capturePipe != null) { try { await capturePipe; } catch { } }
        if (relay != null) { try { await relay; } catch { } }
        tls?.Dispose();
        cts.Dispose();
    }
}
