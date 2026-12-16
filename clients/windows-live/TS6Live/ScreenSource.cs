using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

namespace TS6Live;
internal sealed record ScreenSource(int Index,int Width,int Height,long WindowHandle=0,int ProcessId=0,string WindowTitle="",bool WgcMonitor=false){
    public bool IsWindow=>WindowHandle!=0;
    internal static readonly string[] Profiles={"480p","720p","1080p","1440p"};
    public bool Supports(string preset){
        var q=new LiveQuality(preset,30,500);
        return Width>=q.Width && Height>=q.Height;
    }
    public override string ToString()=> IsWindow ? $"Fenster: {WindowTitle} Â· {Width} Ã— {Height}" : $"Bildschirm {Index+1} Â· {Width} Ã— {Height} ({(WgcMonitor?"WGC":"DXGI")} {Index})";
    public static Task<ScreenSource?> ProbeAsync(int index,CancellationToken ct)=>ProbeInputAsync(new ScreenSource(index,0,0),$"ddagrab=output_idx={index}:framerate=1:draw_mouse=0",ct);
    public static Task<ScreenSource?> ProbeWgcAsync(int index,CancellationToken ct)=>ProbeInputAsync(new ScreenSource(index,0,0,WgcMonitor:true),$"gfxcapture=monitor_idx={index}:max_framerate=15:capture_cursor=0:display_border=0",ct);
        // Screenshot preflight checks identity only. FFmpeg will check capture availability.
    public void ValidateScreenshotWindow(){
        if(!IsWindow)return;
        var h=new IntPtr(WindowHandle);
        if(GetWindowThreadProcessId(h,out uint actual)==0 || actual!=(uint)ProcessId)
            throw new InvalidOperationException("Fenster geschlossen oder Fensterhandle geaendert. Quellen aktualisieren.");
        if(IsIconic(h))
            throw new InvalidOperationException("Fenster ist minimiert. Bitte wiederherstellen und Screenshot aktualisieren.");
        if(!IsWindowVisible(h))
            throw new InvalidOperationException("Fenster ist nicht sichtbar. Bitte oeffnen und Screenshot aktualisieren.");
    }

    public Task<ScreenSource?> VerifyAsync(CancellationToken ct){
        if(!IsWindow)return WgcMonitor?ProbeWgcAsync(Index,ct):ProbeAsync(Index,ct);
        // TS6_WGC_STREAM_V101: validate window identity and fresh physical bounds.
        // The real encoder verifies capture; no second WGC session before it.
        ct.ThrowIfCancellationRequested();
        ValidateScreenshotWindow();
        if(!WindowBounds(WindowHandle,ProcessId,out int w,out int h))
            throw new InvalidOperationException("Fenster nicht erreichbar oder Fenstergroesse konnte nicht bestimmt werden. Quellen aktualisieren.");
        return Task.FromResult<ScreenSource?>(this with {Width=w,Height=h});
    }
    // TS6_WINDOWS_V113: enumerate each top-level HWND, not one window per PID.
    [System.Runtime.InteropServices.UnmanagedFunctionPointer(System.Runtime.InteropServices.CallingConvention.Winapi)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    delegate bool SourceWindowCallback(IntPtr hwnd,IntPtr data);
    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint="EnumWindows", SetLastError=true)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    static extern bool EnumerateSourceWindows(SourceWindowCallback callback,IntPtr data);
    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint="GetWindowTextW", CharSet=System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling=true)]
    static extern int ReadSourceWindowText(IntPtr hwnd,System.Text.StringBuilder text,int capacity);
    [System.Runtime.InteropServices.DllImport("dwmapi.dll", EntryPoint="DwmGetWindowAttribute", ExactSpelling=true)]
    static extern int ReadSourceWindowCloaked(IntPtr hwnd,int attribute,out int value,int size);

    public static IEnumerable<ScreenSource> Windows(){
        var result=new List<ScreenSource>();
        var seen=new HashSet<long>();
        SourceWindowCallback callback=(hwnd,_)=>{
            long h=hwnd.ToInt64();
            if(h==0 || !seen.Add(h) || !IsWindowVisible(hwnd) || IsIconic(hwnd))return true;
            if(GetWindowThreadProcessId(hwnd,out uint pid)==0 || pid==0 || pid>int.MaxValue || pid==(uint)Environment.ProcessId)return true;
            // DWMWA_CLOAKED=14: exclude hidden shell/virtual-desktop windows.
            if(ReadSourceWindowCloaked(hwnd,14,out int cloaked,sizeof(int))==0 && cloaked!=0)return true;
            var titleBuffer=new System.Text.StringBuilder(4096);
            if(ReadSourceWindowText(hwnd,titleBuffer,titleBuffer.Capacity)<=0)return true;
            string title=titleBuffer.ToString().Trim();
            if(string.IsNullOrWhiteSpace(title) || !WindowBounds(h,(int)pid,out int w,out int ht))return true;
            result.Add(new ScreenSource(0,w,ht,h,(int)pid,title));
            return true;
        };
        EnumerateSourceWindows(callback,IntPtr.Zero);
        // Same titles are possible even within one process. Keep every HWND selectable.
        var duplicateTitles=new HashSet<string>(result.GroupBy(x=>x.WindowTitle,StringComparer.CurrentCultureIgnoreCase)
            .Where(g=>g.Count()>1).Select(g=>g.Key),StringComparer.CurrentCultureIgnoreCase);
        return result.Select(x=>duplicateTitles.Contains(x.WindowTitle)
                ? x with {WindowTitle=$"{x.WindowTitle} [HWND 0x{x.WindowHandle:X}]"} : x)
            .OrderBy(x=>x.WindowTitle,StringComparer.CurrentCultureIgnoreCase).ThenBy(x=>x.WindowHandle).ToList();
    }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    struct Rect {public int Left,Top,Right,Bottom;}
    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "IsWindow")] static extern bool NativeIsWindow(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd,int attr,out Rect rect,int size);
    static bool WindowBounds(long handle,int pid,out int width,out int height){
        width=height=0; var h=new IntPtr(handle);
        if(!NativeIsWindow(h)||!IsWindowVisible(h)||IsIconic(h)||GetWindowThreadProcessId(h,out uint actual)==0||actual!=(uint)pid||DwmGetWindowAttribute(h,9,out var r,16)!=0)return false;
        width=r.Right-r.Left;height=r.Bottom-r.Top;return width>0&&height>0;
    }
    private static async Task<ScreenSource?> ProbeInputAsync(ScreenSource source,string input,CancellationToken ct){
        string ffmpeg=Path.Combine(AppContext.BaseDirectory,"ffmpeg.exe");
        if(!File.Exists(ffmpeg))throw new FileNotFoundException("ffmpeg.exe fehlt im Programmordner.");
        var psi=new ProcessStartInfo(ffmpeg){UseShellExecute=false,CreateNoWindow=true,RedirectStandardError=true,WorkingDirectory=AppContext.BaseDirectory};
        foreach(var arg in new[]{"-hide_banner","-nostdin","-loglevel","info","-f","lavfi","-i",input,"-map","0:v:0","-frames:v","1","-c:v","wrapped_avframe","-f","null","-"})psi.ArgumentList.Add(arg);
        using var proc=new Process{StartInfo=psi};
        if(!proc.Start())throw new InvalidOperationException("FFmpeg-QuellenprÃ¼fung konnte nicht gestartet werden.");
        var read=proc.StandardError.ReadToEndAsync();
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        try{
            await proc.WaitForExitAsync(timeout.Token);
            string log=await read.WaitAsync(timeout.Token);
            if(proc.ExitCode!=0)return null;
            var m=Regex.Match(log,@"Stream #0:0: Video:[^\r\n]*?\b(?<w>[1-9]\d{2,4})x(?<h>[1-9]\d{2,4})\b");
            if(!m.Success)return null;
            return source with {Width=int.Parse(m.Groups["w"].Value),Height=int.Parse(m.Groups["h"].Value)};
        }catch(OperationCanceledException) when(!ct.IsCancellationRequested){return null;}
        finally{
            try{if(!proc.HasExited){proc.Kill(true);await proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2));}}catch{}
        }
    }
}
