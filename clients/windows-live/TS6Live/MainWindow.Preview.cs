using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace TS6Live;
public partial class MainWindow {
    // TS6_SCREENSHOT_V092: single local screenshot instead of continuous preview.
    private CancellationTokenSource? previewCancellation;
    private Task? previewTask;
    private long previewGeneration;
    private const int PreviewWidth=960, PreviewHeight=540;

    private void Preview_Click(object sender,RoutedEventArgs e)=>RequestScreenshot();

    private async void RequestScreenshot(){
        if(PreviewImage==null || PreviewStatus==null || ScreenBox==null || CursorBox==null || closeAfterStop || active!=null)return;
        var previous=previewTask;
        CancelPreview();
        long generation=previewGeneration;
        PreviewImage.Source=null;
        PreviewStatus.Text="Screenshot wird aufgenommen ...";
        var source=ScreenBox.SelectedItem as ScreenSource;
        bool cursor=CursorBox.IsChecked==true;
        if(previous!=null)await previous;
        if(generation!=previewGeneration || closeAfterStop || active!=null)return;
        if(source==null){PreviewStatus.Text="Aufnahmequelle auswaehlen.";return;}
        var cts=new CancellationTokenSource();
        previewCancellation=cts;
        previewTask=CaptureScreenshotAsync(source,cursor,generation,cts);
        await previewTask;
    }

    private void CancelPreview(){
        previewGeneration++;
        if(previewCancellation!=null && !previewCancellation.IsCancellationRequested)previewCancellation.Cancel();
    }
    private async Task StopPreviewAsync(){
        var task=previewTask;
        CancelPreview();
        if(task!=null)await task;
    }

    private async Task CaptureScreenshotAsync(ScreenSource source,bool cursor,long generation,CancellationTokenSource cts){
        await Task.Yield();
        var ct=cts.Token;
        Process? p=null;
        Task<string>? stderr=null;
        CancellationTokenRegistration killRegistration=default;
        bool started=false;
        string? failure=null;
        try{
            ct.ThrowIfCancellationRequested();
            if(source.IsWindow){
                // TS6_SCREENSHOT_V093: one WGC capture, not probe followed by capture.
                source.ValidateScreenshotWindow();
            }else{
                var verified=await source.VerifyAsync(ct);
                if(verified==null)throw new InvalidOperationException("Bildschirm nicht erreichbar. Quellen aktualisieren.");
            }
            ct.ThrowIfCancellationRequested();
            int mouse=cursor?1:0;
            bool wgc=source.IsWindow || source.WgcMonitor;
            string input=wgc
                ? $"gfxcapture={(source.IsWindow?$"hwnd={source.WindowHandle}":$"monitor_idx={source.Index}")}:max_framerate=10:capture_cursor={mouse}:display_border=0:width={PreviewWidth}:height={PreviewHeight}:resize_mode=scale_aspect:scale_mode=bilinear"
                : $"ddagrab=output_idx={source.Index}:framerate=10:draw_mouse={mouse}";
            string filter=wgc ? "hwdownload,format=bgra" :
                $"hwdownload,format=bgra,scale={PreviewWidth}:{PreviewHeight}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={PreviewWidth}:{PreviewHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=bgra";
            string ffmpeg=Path.Combine(AppContext.BaseDirectory,"ffmpeg.exe");
            if(!File.Exists(ffmpeg))throw new FileNotFoundException("ffmpeg.exe fehlt im Programmordner.");
            var psi=new ProcessStartInfo(ffmpeg){UseShellExecute=false,CreateNoWindow=true,RedirectStandardError=true,RedirectStandardOutput=true,WorkingDirectory=AppContext.BaseDirectory};
            foreach(var arg in new[]{"-hide_banner","-loglevel","error","-nostdin","-f","lavfi","-i",input,"-map","0:v:0","-vf",filter,"-an","-frames:v","1","-c:v","rawvideo","-threads:v","1","-pix_fmt","bgra","-f","rawvideo","pipe:1"})psi.ArgumentList.Add(arg);
            p=new Process{StartInfo=psi};
            if(!p.Start())throw new InvalidOperationException("Screenshotprozess konnte nicht gestartet werden.");
            started=true;
            var child=p;
            using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(10));
            killRegistration=deadline.Token.Register(()=>{try{if(!child.HasExited)child.Kill(true);}catch{}});
            stderr=p.StandardError.ReadToEndAsync();
            var frame=new byte[PreviewWidth*PreviewHeight*4];
            await p.StandardOutput.BaseStream.ReadExactlyAsync(frame.AsMemory(),deadline.Token);
            await p.WaitForExitAsync(deadline.Token);
            if(p.ExitCode!=0)throw new InvalidOperationException("FFmpeg Exit-Code: "+p.ExitCode);
            ct.ThrowIfCancellationRequested();
            if(source.IsWindow)source.ValidateScreenshotWindow();
            if(generation!=previewGeneration || active!=null)return;
            var bitmap=BitmapSource.Create(PreviewWidth,PreviewHeight,96,96,PixelFormats.Bgr32,null,frame,PreviewWidth*4);
            bitmap.Freeze();
            PreviewImage.Source=bitmap;
            PreviewStatus.Text=$"Screenshot von {DateTime.Now:HH:mm:ss} | Nur lokal";
        }catch(OperationCanceledException) when(ct.IsCancellationRequested){}
        catch(OperationCanceledException){failure=source.IsWindow ? "Screenshot: Fenster lieferte innerhalb des Zeitlimits keinen Frame. Fenster wiederherstellen oder bewegen und erneut versuchen." : "Screenshot: Zeitlimit erreicht.";}
        catch(EndOfStreamException){if(!ct.IsCancellationRequested)failure="Screenshot: FFmpeg lieferte kein vollstaendiges Bild. Fenster kann nicht aufnehmbar sein.";}
        catch(Exception ex){if(!ct.IsCancellationRequested)failure="Screenshot: "+ex.Message;}
        finally{
            if(p!=null){
                if(started){
                    try{if(!p.HasExited)p.Kill(true);await p.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));}catch(Exception ex){if(!ct.IsCancellationRequested)failure??=ex.Message;}
                    if(stderr!=null){try{var detail=await stderr.WaitAsync(TimeSpan.FromSeconds(2));if(failure!=null && !string.IsNullOrWhiteSpace(detail))failure+=" | "+detail.Trim();}catch{}}
                }
                killRegistration.Dispose();p.Dispose();
            }
            if(ReferenceEquals(previewCancellation,cts)){previewCancellation=null;previewTask=null;}
            if(failure!=null && generation==previewGeneration && !ct.IsCancellationRequested){PreviewImage.Source=null;PreviewStatus.Text=failure;Log(failure);}
            cts.Dispose();
        }
    }
}
