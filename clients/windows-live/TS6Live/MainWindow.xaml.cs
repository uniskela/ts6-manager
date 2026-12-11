using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;

namespace TS6Live;
public partial class MainWindow : Window {
    CancellationTokenSource? active;
    bool busy, connected, closeAfterStop;
    LiveApi? api;
    public MainWindow(){
        InitializeComponent();
        ResolutionBox.SelectionChanged += (_,_)=>ApplySuggestedBitrate();
        FpsBox.SelectionChanged += (_,_)=>ApplySuggestedBitrate();
        ApplySuggestedBitrate();
    }
    void ApplySuggestedBitrate(){
        if(ResolutionBox.SelectedItem is not ComboBoxItem r || FpsBox.SelectedItem is not ComboBoxItem f)return;
        int target=((r.Content as string),(f.Content as string)) switch {
            ("480p","30")=>1000,("480p","60")=>1500,
            ("720p","30")=>2000,("720p","60")=>3500,
            ("1080p","30")=>3500,("1080p","60")=>6000,
            ("1440p","30")=>5000,("1440p","60")=>8000,_=>4500
        };
        foreach(var item in BitrateBox.Items){
            if(item is ComboBoxItem b && int.TryParse(b.Content as string,out int rate) && rate==target){BitrateBox.SelectedItem=b;break;}
        }
    }
    void Log(string line){ Dispatcher.BeginInvoke(new Action(()=>{
        if(closeAfterStop && !IsLoaded)return;
        if(line.StartsWith("[Sender] frame=")){
            var fps=Regex.Match(line,@"\bfps=\s*([\d.]+)");var rate=Regex.Match(line,@"\bbitrate=\s*([\d.]+)kbits/s");
            if(fps.Success && rate.Success)MetricsText.Text=$"{fps.Groups[1].Value} FPS Â· {rate.Groups[1].Value} kbit/s";
            return;
        }
        if(line.StartsWith("[Encoder] frame="))return;
        if(LogBox.Text.Length>26000)LogBox.Text=LogBox.Text[^16000..];
        LogBox.AppendText(line+Environment.NewLine);LogBox.ScrollToEnd();
    }));}
    void Controls(){if(StartButton==null || RefreshButton==null || StopButton==null || Settings==null || BotBox==null)return;if(StartButton==null)return;StartButton.IsEnabled=(!busy && connected && BotBox.SelectedItem is Bot {Available:true}) && ScreenBox?.SelectedItem is ScreenSource && ResolutionBox?.SelectedItem is ComboBoxItem;RefreshButton.IsEnabled=!busy;StopButton.IsEnabled=active!=null && !active.IsCancellationRequested;Settings.IsEnabled=!busy;}
    void ScreenChanged(object sender,SelectionChangedEventArgs e){UpdateResolutions();RequestScreenshot();}
    void ResolutionChanged(object sender,SelectionChangedEventArgs e)=>Controls();
    void UpdateResolutions(){
        if(ScreenBox==null || ResolutionBox==null || SourceText==null)return;
        string? previous=(ResolutionBox.SelectedItem as ComboBoxItem)?.Content as string;
        var screen=ScreenBox.SelectedItem as ScreenSource;
        var options=screen==null ? Array.Empty<string>() : ScreenSource.Profiles.Where(p=>screen.Supports(p)).ToArray();
        ResolutionBox.ItemsSource=options.Select(p=>new ComboBoxItem {Content=p}).ToArray();
        string? selected=previous!=null && options.Contains(previous) ? previous : previous==null && options.Contains("1080p") ? "1080p" : options.LastOrDefault();
        ResolutionBox.SelectedItem=ResolutionBox.Items.Cast<ComboBoxItem>().FirstOrDefault(p=>(string)p.Content==selected);
        SourceText.Text=screen==null ? "Keine Aufnahmequelle ausgewÃ¤hlt." : options.Length==0 ? "Quelle zu klein fÃ¼r 480p." : $"Quelle: {screen.Width} Ã— {screen.Height} Â· maximal {options[^1]}";
        Controls();
    }
    async void Screens_Click(object sender,RoutedEventArgs e)=>await RefreshScreens();
    async Task RefreshScreens(){
        if(busy)return;
        busy=true;Controls();SourceText.Text="Bildschirme werden geprÃ¼ft â€¦";
        var previous=ScreenBox.SelectedItem as ScreenSource;
        try{
            await StopPreviewAsync();
            var screens=new List<ScreenSource>();
            // WGC and DXGI indices are independent. Never substitute one for the other.
            for(int i=0;i<4;i++){
                var wgc=await ScreenSource.ProbeWgcAsync(i,CancellationToken.None);
                if(wgc!=null)screens.Add(wgc);
            }
            // Probe the same four DXGI outputs supported by v0.4, not WPF logical coordinates.
            for(int i=0;i<4;i++){
                var screen=await ScreenSource.ProbeAsync(i,CancellationToken.None);
                if(screen!=null)screens.Add(screen);
            }
            screens.AddRange(ScreenSource.Windows());
            ScreenBox.ItemsSource=screens;
            ScreenBox.SelectedItem=screens.FirstOrDefault(s=>previous!=null && s.Index==previous.Index && s.WindowHandle==previous.WindowHandle && s.ProcessId==previous.ProcessId && s.WgcMonitor==previous.WgcMonitor)??screens.FirstOrDefault();
            UpdateResolutions();
            if(screens.Count==0)SourceText.Text="Keine nutzbare DXGI-Quelle gefunden. Bildschirme erneut aktualisieren.";
        }catch(Exception e){ScreenBox.ItemsSource=Array.Empty<ScreenSource>();UpdateResolutions();SourceText.Text=e.Message;Log(e.Message);}
        finally{busy=false;Controls();if(closeAfterStop)Close();}
    }
    void SetBots(Bot[] bots){int? id=(BotBox.SelectedItem as Bot)?.Id;BotBox.ItemsSource=bots;BotBox.SelectedItem=bots.FirstOrDefault(b=>b.Available && b.Id==id)??bots.FirstOrDefault(b=>b.Available);Controls();}
    async void OnLoaded(object sender,RoutedEventArgs e){await RefreshScreens();if(!closeAfterStop)await Refresh();}
    async void Refresh_Click(object sender,RoutedEventArgs e)=>await Refresh();
    void BotChanged(object sender,SelectionChangedEventArgs e)=>Controls();
    async Task Refresh(){if(busy)return;busy=true;connected=false;Controls();try{
        api??=new LiveApi();using var cts=new CancellationTokenSource(TimeSpan.FromSeconds(50));
        var bots=await LoginOrPairAsync();connected=true;SetBots(bots);AuthText.Text="GerÃ¤t authentifiziert";StatusText.Text="Bot auswÃ¤hlen und Stream starten.";
    }catch(Exception e){AuthText.Text="Nicht verbunden";StatusText.Text=e.Message;Log(e.Message);}finally{busy=false;Controls();if(closeAfterStop)Close();}}
    async void Start_Click(object sender,RoutedEventArgs e){
        if(busy||api==null||BotBox.SelectedItem is not Bot {Available:true} bot)return;
        if(ScreenBox.SelectedItem is not ScreenSource source)return;
        int screen=source.Index;bool sound=SoundBox.IsChecked==true,cursor=CursorBox.IsChecked==true;
        if(screen<0 || ResolutionBox.SelectedItem is not ComboBoxItem resolution || FpsBox.SelectedItem is not ComboBoxItem fps || BitrateBox.SelectedItem is not ComboBoxItem rate)return;
        var quality=new LiveQuality((string)resolution.Content,int.Parse((string)fps.Content),int.Parse((string)rate.Content));
        if(!source.Supports(quality.Preset)){UpdateResolutions();return;}
        bool scale=source.Width!=quality.Width||source.Height!=quality.Height;
        if(MessageBox.Show($"{source} wird an {bot.Name} Ã¼bertragen. {quality}. {(sound ? "Systemsound wird vollstÃ¤ndig Ã¼bertragen." : "Ohne Systemsound.")} Fortfahren?","TS6 Live",MessageBoxButton.OKCancel,MessageBoxImage.Question)!=MessageBoxResult.OK)return;
        busy=true;active=new CancellationTokenSource();var ct=active.Token;Controls();string? lease=null;TS6TlsPublisher? publisher=null;bool started=false, startAttempted=false;
        try{
            await StopPreviewAsync();
            ct.ThrowIfCancellationRequested();
            PreviewTabs.SelectedIndex=1;
            LogBox.Clear();MetricsText.Text="â€” FPS Â· â€” kbit/s";StatusText.Text="GerÃ¤t und Bot werden geprÃ¼ft â€¦";
            if(!File.Exists(Path.Combine(AppContext.BaseDirectory,"ffmpeg.exe")))throw new FileNotFoundException("ffmpeg.exe fehlt im Programmordner.");
            StatusText.Text="Hardware-Encoder wird geprÃ¼ft â€¦";
            string encoder=await EncoderProfile.DetectAsync(Path.Combine(AppContext.BaseDirectory,"ffmpeg.exe"),quality.Width,quality.Height,quality.Framerate,quality.BitrateKbps,Log,ct);
            var bots=await api.Login(ct);if(!bots.Any(b=>b.Id==bot.Id&&b.Available))throw new InvalidOperationException("Der gewÃ¤hlte Bot ist nicht mehr verfÃ¼gbar.");
            var currentSource=await source.VerifyAsync(ct);
            if(source.IsWindow && currentSource!=null)
                Log($"WGC Fensterpruefung: {currentSource.Width}x{currentSource.Height}, Profil {quality.Width}x{quality.Height}, PID {currentSource.ProcessId}");
            if(currentSource==null || !currentSource.Supports(quality.Preset) || (!source.IsWindow && (currentSource.Width!=source.Width || currentSource.Height!=source.Height)))
                throw new InvalidOperationException("Aufnahmequelle nicht erreichbar oder zu klein. Bitte Quellen aktualisieren und erneut auswÃ¤hlen.");
            scale=currentSource.Width!=quality.Width || currentSource.Height!=quality.Height;
            lease=await api.Reserve(bot.Id,quality,ct);string token=await api.Publish(bot.Id,lease,ct);
            StatusText.Text="VerschlÃ¼sselte Verbindung wird aufgebaut â€¦";
            bool processAudio=sound && source.IsWindow && ApplicationAudioBox.IsChecked==true;
            int gainDb=AudioGainBox.SelectedItem is ComboBoxItem gainItem && int.TryParse(gainItem.Tag as string,out int g) ? g : 6;
            publisher=await Task.Run(()=>TS6TlsPublisher.StartAsync(api.Route, token,screen,sound,cursor,quality,scale,Log,source.WindowHandle,source.ProcessId,encoder,source.WgcMonitor,processAudio,gainDb));ct.ThrowIfCancellationRequested();
            await publisher.WaitForVideoFormatAsync(ct);
            startAttempted=true;
            using(var r=await TS6TlsPublisher.WaitForStartAsync(()=>api.Action("start",bot.Id,lease,ct),publisher))await api.Check(r,ct);
            started=true;StatusText.Text=$"LIVE Â· {bot.Name}";Log("Stream gestartet.");
            var clock=Stopwatch.StartNew();
            long next=7000;
            long lastHeartbeatOk=0;
            int heartbeatFailures=0;

            // TS6_LIVE_HEARTBEAT_V114
            while(true){
                await Task.Delay(500,ct);

                if(!publisher.Running)
                    throw new InvalidOperationException(
                        "Encoder, Sender oder TLS-Verbindung beendet.");

                StatusText.Text=$"LIVE Â· {bot.Name} Â· {clock.Elapsed:hh\\:mm\\:ss}";

                if(clock.ElapsedMilliseconds<next)
                    continue;

                long heartbeatStarted=clock.ElapsedMilliseconds;
                long remaining=60000-(heartbeatStarted-lastHeartbeatOk);

                if(remaining<=0)
                    throw new TimeoutException(
                        "Heartbeat seit 60 Sekunden nicht bestaetigt.");

                using var heartbeatTimeout=
                    CancellationTokenSource.CreateLinkedTokenSource(ct);

                heartbeatTimeout.CancelAfter(
                    TimeSpan.FromMilliseconds(Math.Min(15000,remaining)));

                try {
                    using var h=await api.Action(
                        "heartbeat",bot.Id,lease,heartbeatTimeout.Token);

                    await api.Check(h,heartbeatTimeout.Token);

                    if(heartbeatFailures>0)
                        Log("Heartbeat: Verbindung wiederhergestellt.");

                    heartbeatFailures=0;
                    lastHeartbeatOk=clock.ElapsedMilliseconds;
                    next=Math.Max(heartbeatStarted+7000,lastHeartbeatOk);

                } catch(Exception ex) when(
                    !ct.IsCancellationRequested &&
                    (
                        ex is OperationCanceledException ||
                        ex is TimeoutException ||
                        (ex is HttpRequestException httpError &&
                            (httpError.StatusCode==null ||
                             (int)httpError.StatusCode==429 ||
                             (int)httpError.StatusCode>=500)) ||
                        (ex is InvalidOperationException &&
                            Regex.IsMatch(ex.Message,
                                @"\(HTTP (429|5\d\d)\)$"))
                    )
                ){
                    heartbeatFailures++;

                    if(!publisher.Running)
                        throw new InvalidOperationException(
                            "Encoder, Sender oder TLS-Verbindung beendet.");

                    long elapsed=clock.ElapsedMilliseconds-lastHeartbeatOk;

                    if(elapsed>=60000)
                        throw new TimeoutException(
                            "Heartbeat seit 60 Sekunden nicht bestaetigt.");

                    int retryMs=Math.Min(
                        8000,1000*(1<<Math.Min(heartbeatFailures-1,3)));

                    next=Math.Min(
                        clock.ElapsedMilliseconds+retryMs,
                        lastHeartbeatOk+60000);

                    Log($"Heartbeat: temporaerer Netzwerkfehler #{heartbeatFailures}; erneuter Versuch in maximal {retryMs/1000}s. Stream bleibt aktiv.");
                }
            }
        }catch(OperationCanceledException) when(ct.IsCancellationRequested){Log("Stopp angefordert.");}
        catch(Exception ex){Log("Fehler: "+ex.Message);}
        finally{
            StatusText.Text="Stream wird beendet â€¦";Controls();
            if(lease!=null && startAttempted){try{using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(8));using var r=await api.Action("stop",bot.Id,lease,timeout.Token);Log($"Streamstopp: HTTP {(int)r.StatusCode}");}catch{Log("Stopp nicht bestÃ¤tigt; Server-Watchdog Ã¼bernimmt.");}}
            if(publisher!=null){try{await publisher.DisposeAsync();}catch{Log("Lokale Transportbereinigung nicht vollstÃ¤ndig bestÃ¤tigt.");}}
            if(lease!=null&&!started){try{using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(8));using var r=await api.Action("release",bot.Id,lease,timeout.Token);Log($"Reservierung freigeben: HTTP {(int)r.StatusCode}");}catch{Log("Reservierung lÃ¤uft serverseitig ab.");}}
            try{using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(5));await api.Logout(timeout.Token);}catch{Log("Logout nicht bestÃ¤tigt; Sitzung lÃ¤uft ab.");}
            active.Dispose();active=null;connected=false;busy=false;StatusText.Text="Beendet Â· Bots aktualisieren fÃ¼r einen neuen Stream";AuthText.Text="Sitzung beendet";Controls();if(closeAfterStop)Close();
        }
    }
    void Stop_Click(object sender,RoutedEventArgs e){active?.Cancel();Controls();}
    void OnClosing(object? sender,CancelEventArgs e){CancelPreview();if(busy){e.Cancel=true;closeAfterStop=true;active?.Cancel();Controls();return;}api?.Dispose();}
}
