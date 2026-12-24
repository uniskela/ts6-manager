using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

// Same encoder settings in the GUI preflight and capture worker.
internal static class EncoderProfile
{
    public static bool Supported(string name) => name is "h264_nvenc" or "h264_amf" or "h264_qsv";
    public static string Label(string name) => name switch {
        "h264_nvenc" => "NVIDIA NVENC", "h264_amf" => "AMD AMF", "h264_qsv" => "Intel Quick Sync", _ => name
    };
    public static string[] Options(string name, int height, int fps, int kbps)
    {
        if (!Supported(name)) throw new ArgumentException("Unknown hardware encoder");
        var a = new List<string> { "-c:v", name };
        if (name == "h264_nvenc") a.AddRange(new[]{"-preset","p4","-tune","ll","-rc","cbr","-zerolatency","1"});
        else if (name == "h264_amf") a.AddRange(new[]{"-usage","ultralowlatency","-rc","cbr"});
        else a.AddRange(new[]{"-preset","veryfast","-async_depth","1"});
        a.AddRange(new[]{"-profile:v","high"});
        // Preserve the known NVIDIA level settings; AMF/QSV choose their level automatically.
        if (name == "h264_nvenc") a.AddRange(new[]{"-level:v",height==1440?"5.1":"4.2"});
        a.AddRange(new[]{"-b:v",$"{kbps}k","-maxrate",$"{kbps}k","-bufsize",$"{kbps}k","-g",(fps/2).ToString(),"-bf","0"});
        return a.ToArray();
    }
    public static string? Filter(string name, long hwnd, bool scale, int width, int height)
    {
        if (hwnd==0 && scale)
            return $"hwdownload,format=bgra,scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=nv12";
        if (name != "h264_nvenc") return "hwdownload,format=bgra,format=nv12";
        return null;
    }
    public static async Task<string> DetectAsync(string ffmpeg, int width, int height, int fps, int kbps, Action<string> log, CancellationToken ct)
    {
        foreach (var name in new[]{"h264_nvenc","h264_amf","h264_qsv"}) {
            ct.ThrowIfCancellationRequested();
            var psi = new ProcessStartInfo(ffmpeg) { UseShellExecute=false, CreateNoWindow=true, RedirectStandardError=true, RedirectStandardOutput=true };
            foreach(var a in new[]{"-hide_banner","-loglevel","error","-nostdin","-f","lavfi","-i",$"testsrc2=size={width}x{height}:rate={fps}","-frames:v","30","-pix_fmt","nv12"}) psi.ArgumentList.Add(a);
            foreach(var a in Options(name,height,fps,kbps)) psi.ArgumentList.Add(a);
            foreach(var a in new[]{"-an","-f","null","-"}) psi.ArgumentList.Add(a);
            using var p = new Process { StartInfo=psi };
            bool started=false;
            try {
                started=p.Start();
                if (!started) continue;
                var error=p.StandardError.ReadToEndAsync();
                var output=p.StandardOutput.ReadToEndAsync();
                using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
                deadline.CancelAfter(TimeSpan.FromSeconds(10));
                await p.WaitForExitAsync(deadline.Token);
                await Task.WhenAll(error,output).WaitAsync(deadline.Token);
                if(p.ExitCode==0) { log("Hardware-Encoder: "+Label(name)); return name; }
                log(Label(name)+" nicht initialisierbar (Exit "+p.ExitCode+").");
            } catch(OperationCanceledException) when(!ct.IsCancellationRequested) { log(Label(name)+": Encoder-Test Timeout."); }
            finally { if(started) { try { if(!p.HasExited) { p.Kill(true); await p.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2)); } } catch {} } }
        }
        ct.ThrowIfCancellationRequested();
        throw new InvalidOperationException("Kein funktionsfaehiger H.264-Hardware-Encoder. Bitte Grafiktreiber pruefen. Kein CPU-Fallback.");
    }
}
