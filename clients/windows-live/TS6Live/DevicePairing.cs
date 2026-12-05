using System;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

namespace TS6Live;
internal sealed class DeviceApprovalRequiredException : Exception {
    public DeviceApprovalRequiredException():base("GerÃ¤t ist noch nicht freigegeben oder wurde gesperrt."){}
}
internal sealed partial class LiveApi {
    public async Task RequestDeviceApprovalAsync(string nickname,Action<string> codeReady,CancellationToken ct){
        using var start=await Request(HttpMethod.Post,"pair/start",new {publicKey=B64(signer.ExportSubjectPublicKeyInfo())},ct,false);
        var j=await Read(start,ct);string requestId=Token(j,"requestId");
        if(Str(j,"deviceId")!=deviceId)throw new InvalidOperationException("Falscher GerÃ¤tefingerabdruck.");
        string code=j.GetProperty("code").ToString();if(!System.Text.RegularExpressions.Regex.IsMatch(code,"^[0-9]{6}$"))throw new InvalidOperationException("UngÃ¼ltiger Vergleichscode.");
        string signature=Sign($"ts6-live/pair/v1:{deviceId}:{requestId}",j);
        codeReady(code);
        using var proof=await Request(HttpMethod.Post,"pair/prove",new {requestId,signature,nickname},ct,false);
        await Read(proof,ct);
    }
}
public partial class MainWindow {
    private string? AskTeamSpeakNickname(){
        var dialog=new Window{Title="TS6 Live â€“ GerÃ¤tefreigabe",Owner=this,WindowStartupLocation=WindowStartupLocation.CenterOwner,Width=480,SizeToContent=SizeToContent.Height,ResizeMode=ResizeMode.NoResize,Background=System.Windows.Media.Brushes.White,Foreground=System.Windows.Media.Brushes.Black};
        var panel=new StackPanel{Margin=new Thickness(20)};
        panel.Children.Add(new TextBlock{Text="Verbinde dich mit TeamSpeak mit Streaming-Berechtigung und gehe in den Channel eines erlaubten Videobots. Gib deinen exakten TeamSpeak-Nicknamen ein. Du erhÃ¤ltst eine private Nachricht mit einem Freigabelink.",TextWrapping=TextWrapping.Wrap,Foreground=System.Windows.Media.Brushes.Black});
        var input=new TextBox{Margin=new Thickness(0,12,0,12),MaxLength=128,Background=System.Windows.Media.Brushes.White,Foreground=System.Windows.Media.Brushes.Black};panel.Children.Add(input);
        var buttons=new StackPanel{Orientation=Orientation.Horizontal,HorizontalAlignment=HorizontalAlignment.Right};
        var ok=new Button{Content="Freigabe anfordern",IsDefault=true,Padding=new Thickness(12,6,12,6),Foreground=System.Windows.Media.Brushes.Black,Background=System.Windows.Media.Brushes.LightGray};
        var cancel=new Button{Content="Abbrechen",IsCancel=true,Padding=new Thickness(12,6,12,6),Margin=new Thickness(8,0,0,0),Foreground=System.Windows.Media.Brushes.Black,Background=System.Windows.Media.Brushes.LightGray};
        ok.Click+=(_,_)=>{if(!string.IsNullOrWhiteSpace(input.Text))dialog.DialogResult=true;};buttons.Children.Add(ok);buttons.Children.Add(cancel);panel.Children.Add(buttons);dialog.Content=panel;dialog.Loaded+=(_,_)=>input.Focus();
        return dialog.ShowDialog()==true?input.Text.Trim():null;
    }
    private async Task<Bot[]> LoginOrPairAsync(){
        var client=api??=new LiveApi();
        using(var initial=new CancellationTokenSource(TimeSpan.FromSeconds(60))){try{return await client.Login(initial.Token);}catch(DeviceApprovalRequiredException){}}
        if(closeAfterStop)throw new OperationCanceledException();
        string? nickname=AskTeamSpeakNickname();if(nickname==null)throw new OperationCanceledException("GerÃ¤tefreigabe abgebrochen.");
        using(var request=new CancellationTokenSource(TimeSpan.FromSeconds(35))){
            await client.RequestDeviceApprovalAsync(nickname,code=>{
                AuthText.Text="Vergleichscode: "+code;
                StatusText.Text="TeamSpeak-PN Ã¶ffnen, Code vergleichen und GerÃ¤t freigeben. Die Anmeldung erfolgt danach automatisch.";
            },request.Token);
        }
        // Bounded polling (one challenge every six seconds), below the auth rate limit.
        var until=DateTime.UtcNow.AddSeconds(105);
        while(DateTime.UtcNow<until && !closeAfterStop){
            await Task.Delay(6000);if(closeAfterStop)break;
            using var attempt=new CancellationTokenSource(TimeSpan.FromSeconds(15));
            try{return await client.Login(attempt.Token);}catch(DeviceApprovalRequiredException){}
        }
        throw new InvalidOperationException("Freigabe nicht bestÃ¤tigt. TeamSpeak-Nicknamen, Channel, Servergruppe und private Nachricht prÃ¼fen; danach Bots aktualisieren.");
    }
}
