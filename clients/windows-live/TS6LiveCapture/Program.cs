using System.Diagnostics;
using NAudio.Wave;
using System.Net;

// Capture worker. Only local FLV output; never receives server credentials.
// TS6_UTF8_V095
Console.OutputEncoding = new System.Text.UTF8Encoding(false);
if (args.Length != 16 || !int.TryParse(args[0], out int screen) || screen < 0 || screen > 15 ||
    !int.TryParse(args[1], out int port) || port < 1024 || port > 65535 ||
    !bool.TryParse(args[2], out bool audio) || !bool.TryParse(args[3], out bool cursor) || !File.Exists(args[4]) ||
    !int.TryParse(args[5],out int width) || !int.TryParse(args[6],out int height) ||
    !((width==854 && height==480)||(width==1280 && height==720)||(width==1920 && height==1080)||(width==2560 && height==1440)) ||
    !int.TryParse(args[7],out int fps) || (fps!=30 && fps!=60) ||
    !int.TryParse(args[8],out int kbps) || kbps<500 || kbps>8000 || kbps%500!=0 ||
    !bool.TryParse(args[9],out bool scale) || !long.TryParse(args[10],out long hwnd) || hwnd<0 || !int.TryParse(args[11],out int pid) || (hwnd==0 ? pid!=0 : pid<=0))
    return 2;
if(hwnd!=0 && !WindowGuard.Valid(hwnd,pid,width,height)) { Console.Error.WriteLine("Fenster nicht erreichbar oder zu klein."); return 4; }
if(!bool.TryParse(args[13],out bool wgcMonitor) || (wgcMonitor && hwnd!=0))return 2;
string encoder=args[12];
if(!EncoderProfile.Supported(encoder)) return 2;
Console.WriteLine("Hardware-Encoder: "+EncoderProfile.Label(encoder));
// TS6_AUDIO_V100
if(!bool.TryParse(args[14],out bool processAudio) || (processAudio && (!audio || hwnd==0 || pid<=0)))return 2;
// TS6_WGC_AUDIO_V102
if(!int.TryParse(args[15],out int gainDb) || gainDb<0 || gainDb>12 || gainDb%3!=0)return 2;
Console.WriteLine(!audio?"Audio: aus":processAudio?$"Audio: nur Prozess {pid} und Kindprozesse":"Audio: Systemsound");
Console.WriteLine($"Audio-Gain: +{gainDb} dB; Limiter aktiv");
using IWaveIn? capture = audio ? (processAudio ? new ProcessAudioCapture(pid) : new WasapiLoopbackCapture()) : null;
var format = capture?.WaveFormat ?? WaveFormat.CreateIeeeFloatWaveFormat(48000, 2);
if (format.Channels != 2 || (processAudio ? (format.SampleRate != 44100 || format.BitsPerSample != 16 || format.Encoding != WaveFormatEncoding.Pcm) : (format.SampleRate != 48000 || format.BitsPerSample != 32 || format.Encoding != WaveFormatEncoding.IeeeFloat)))
{
    Console.Error.WriteLine("WASAPI: 48 kHz, Stereo, 32 Bit Float erforderlich."); return 3;
}
var buffer = new BufferedWaveProvider(format) { BufferDuration = TimeSpan.FromMilliseconds(500), DiscardOnBufferOverflow = true, ReadFully = true };
var audioStopped = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
if (capture != null) {
    capture.DataAvailable += (_,e) => buffer.AddSamples(e.Buffer,0,e.BytesRecorded);
    capture.RecordingStopped += (_,e) => audioStopped.TrySetResult(e.Exception);
}
var psi = new ProcessStartInfo(args[4]) { UseShellExecute=false, CreateNoWindow=true, RedirectStandardInput=true };
string videoInput=hwnd==0 && !wgcMonitor ? $"ddagrab=output_idx={screen}:framerate={fps}:draw_mouse={(cursor?1:0)}" : $"gfxcapture={(wgcMonitor?$"monitor_idx={screen}":$"hwnd={hwnd}")}:max_framerate={fps}:dup_frames=1:capture_cursor={(cursor?1:0)}:capture_border=1:display_border=0:width={width}:height={height}:resize_mode=scale_aspect:scale_mode=bilinear,fps={fps}";
foreach(var a in new[] {"-hide_banner","-nostdin","-f","lavfi","-i",videoInput, "-f",processAudio?"s16le":"f32le","-ar",format.SampleRate.ToString(System.Globalization.CultureInfo.InvariantCulture),"-ac","2","-i","pipe:0","-map","0:v:0","-map","1:a:0"}) psi.ArgumentList.Add(a);
var filter=EncoderProfile.Filter(encoder,hwnd,scale && !wgcMonitor,width,height);
if(filter!=null){psi.ArgumentList.Add("-vf");psi.ArgumentList.Add(filter);}
foreach(var a in EncoderProfile.Options(encoder,height,fps,kbps)) psi.ArgumentList.Add(a);
foreach(var a in new[]{"-af",$"volume={gainDb}dB,alimiter=limit=0.89:attack=5:release=50:level=0:latency=1"})psi.ArgumentList.Add(a);
foreach(var a in new[]{"-c:a","aac","-b:a","128k","-ar","48000","-ac","2","-tcp_nodelay","1","-flvflags","no_duration_filesize","-f","flv",$"tcp://127.0.0.1:{port}"}) psi.ArgumentList.Add(a);
using var ffmpeg = new Process { StartInfo=psi };
using var cancel = new CancellationTokenSource();
Console.CancelKeyPress += (_,e) => { e.Cancel=true; cancel.Cancel(); };
bool started=false, recording=false;
try {
    if (!ffmpeg.Start()) throw new InvalidOperationException("Encoder start failed"); started=true;
    if(capture!=null){ capture.StartRecording(); recording=true; }
    await Task.Delay(150,cancel.Token);
    var chunk = new byte[format.AverageBytesPerSecond/50];
    var clock=Stopwatch.StartNew(); long next=0, nextWindowCheck=0;
    while(!ffmpeg.HasExited && !cancel.IsCancellationRequested){
        if(hwnd!=0 && clock.ElapsedMilliseconds>=nextWindowCheck){
            if(!WindowGuard.Valid(hwnd,pid,width,height))throw new InvalidOperationException("Fenster geschlossen oder nicht mehr erreichbar.");
            nextWindowCheck=clock.ElapsedMilliseconds+500;
        }
        if(recording && audioStopped.Task.IsCompleted) throw new InvalidOperationException("WASAPI beendet", await audioStopped.Task);
        buffer.Read(chunk,0,chunk.Length);
        try {
            await ffmpeg.StandardInput.BaseStream.WriteAsync(chunk.AsMemory(),cancel.Token).AsTask().WaitAsync(TimeSpan.FromSeconds(3),cancel.Token);
        } catch(TimeoutException ex) {
            throw new TimeoutException("PCM-Pipe: FFmpeg nimmt seit 3 Sekunden keine Audiodaten ab; Video- oder Transportstau moeglich.",ex);
        }
        next+=20; long delay=next-clock.ElapsedMilliseconds;
        if(delay>0) await Task.Delay((int)delay,cancel.Token);
        else if(delay < -200){next=clock.ElapsedMilliseconds;buffer.ClearBuffer();}
    }
    return cancel.IsCancellationRequested ? 0 : ffmpeg.ExitCode;
} catch(OperationCanceledException) when(cancel.IsCancellationRequested){return 0;}
catch(Exception e){Console.Error.WriteLine("Aufnahme beendet: "+e.Message);return 1;}
finally {
    try { if(started && !ffmpeg.HasExited){ffmpeg.Kill(true); await ffmpeg.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));} } catch { }
    if(recording && capture!=null){try{capture.StopRecording(); await audioStopped.Task.WaitAsync(TimeSpan.FromSeconds(3));}catch{}}
}

internal static class WindowGuard {
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct Rect { public int Left,Top,Right,Bottom; }
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd,int attr,out Rect rect,int size);
    internal static bool Valid(long handle,int pid,int width,int height){
        var h=new IntPtr(handle);
        if (!IsWindow(h) ||
            GetWindowThreadProcessId(h,out uint actual)==0 ||
            actual!=(uint)pid) return false;

        // TS6_WINDOW_GUARD_V114
        if (IsIconic(h)) return true;

        // Keep the selected output size when the window is resized.
        return DwmGetWindowAttribute(h,9,out var r,16)==0 &&
            r.Right>r.Left && r.Bottom>r.Top;
    }
}
