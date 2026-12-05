using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace TS6Live;
internal sealed record Bot(int Id,string Name,string Status,bool Available) {
    public override string ToString()=> $"{Name} â€” {(Available?"VerfÃ¼gbar":"Nicht verfÃ¼gbar")} ({Status})";
}
internal sealed record LiveQuality(string Preset,int Framerate,int BitrateKbps) {
    public int Width => Preset switch {"480p"=>854,"720p"=>1280,"1080p"=>1920,"1440p"=>2560,_=>throw new ArgumentException("UngÃ¼ltige AuflÃ¶sung")};
    public int Height => Preset switch {"480p"=>480,"720p"=>720,"1080p"=>1080,"1440p"=>1440,_=>throw new ArgumentException("UngÃ¼ltige AuflÃ¶sung")};
    public override string ToString()=> $"{Preset} Â· {Framerate} FPS Â· {BitrateKbps} kbit/s";
}
internal sealed partial class LiveApi : IDisposable {
readonly HttpClient http;
    internal LiveNetworkRoute Route { get; }
    readonly CngKey key;
    readonly ECDsaCng signer;
    readonly string deviceId;
    string? session;
    static string B64(byte[] b)=>Convert.ToBase64String(b).TrimEnd('=').Replace('+','-').Replace('/','_');
    static string Hash(byte[] b)=>Convert.ToHexString(SHA256.HashData(b)).ToLowerInvariant();
    static string Str(JsonElement j,string field)=>j.GetProperty(field).GetString()??throw new InvalidOperationException("Fehlende Serverantwort: "+field);
    static string Token(JsonElement j,string field){var s=Str(j,field);if(!Regex.IsMatch(s,"^[A-Za-z0-9_-]{43}$"))throw new InvalidOperationException("UngÃ¼ltiger SitzungsschlÃ¼ssel");return s;}
    public LiveApi(){ var settings=ServerSettings.Load(); Route=new LiveNetworkRoute(settings);
        http = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect=false, UseCookies=false, UseProxy=false, ConnectCallback=Route.ConnectHttpAsync, ConnectTimeout=TimeSpan.FromSeconds(8) }) { BaseAddress=settings.ApiUri,Timeout=TimeSpan.FromSeconds(30) };
        var provider=CngProvider.MicrosoftSoftwareKeyStorageProvider;

        key=CngKey.Exists(settings.DeviceKeyName,provider)?CngKey.Open(settings.DeviceKeyName,provider):CngKey.Create(CngAlgorithm.ECDsaP256,settings.DeviceKeyName,new CngKeyCreationParameters{Provider=provider,KeyUsage=CngKeyUsages.Signing,ExportPolicy=CngExportPolicies.None}); signer=new ECDsaCng(key); deviceId=Hash(signer.ExportSubjectPublicKeyInfo());
    }
    string Sign(string expected,JsonElement challenge){if(Str(challenge,"message")!=expected)throw new InvalidOperationException("Challenge stimmt nicht mit der angeforderten Aktion Ã¼berein.");return B64(signer.SignData(Encoding.UTF8.GetBytes(expected),HashAlgorithmName.SHA256,DSASignatureFormat.IeeeP1363FixedFieldConcatenation));}
    async Task<HttpResponseMessage> Request(HttpMethod method,string path,object? body,CancellationToken ct,bool auth=true){
        using var r=new HttpRequestMessage(method,path); if(auth && session!=null)r.Headers.Authorization=new AuthenticationHeaderValue("Bearer",session);if(body!=null)r.Content=JsonContent.Create(body);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(auth ? 10 : 25));
        try {
            return await http.SendAsync(r,deadline.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) {
            throw new TimeoutException("Server-Timeout: " + path);
        }
    }
    static async Task<JsonElement> Read(HttpResponseMessage r,CancellationToken ct){
        if(!r.IsSuccessStatusCode){var msg=(int)r.StatusCode switch {401=>"Sitzung abgelaufen",403=>"Zugriff verweigert (TeamSpeak-Berechtigungen prÃ¼fen)",409=>"Bot oder Streaming-Eingang belegt",429=>"Anfragelimit erreicht",503=>"Streaming-Eingang nicht verfÃ¼gbar",_=>"Serveranfrage fehlgeschlagen"};throw new InvalidOperationException($"{msg} (HTTP {(int)r.StatusCode})");}
        if(r.StatusCode==HttpStatusCode.NoContent)return default;
        using var d=JsonDocument.Parse(await r.Content.ReadAsStringAsync(ct));return d.RootElement.Clone();
    }
    static Bot[] ParseBots(JsonElement j)=>j.GetProperty("bots").EnumerateArray().Select(x=>new Bot(x.GetProperty("id").GetInt32(),Str(x,"name"),Str(x,"status"),x.GetProperty("available").GetBoolean())).ToArray();
    public async Task<Bot[]> Login(CancellationToken ct){
        using var c=await Request(HttpMethod.Post,"auth/challenge",new {deviceId},ct,false);if(c.StatusCode==HttpStatusCode.Forbidden)throw new DeviceApprovalRequiredException();var ch=await Read(c,ct);string nonce=Token(ch,"nonce");
        string signature=Sign($"ts6-live/auth/v1:{deviceId}:{nonce}",ch);
        using var r=await Request(HttpMethod.Post,"auth/verify",new {deviceId,nonce,signature},ct,false);var j=await Read(r,ct);session=Token(j,"sessionToken");return ParseBots(j);
    }
    public async Task<HttpResponseMessage> Action(string action,int botId,string? leaseId,CancellationToken ct,LiveQuality? quality=null){
        if(session==null)throw new InvalidOperationException("Nicht angemeldet");
        if(quality!=null && (action!="reserve" || leaseId!=null))throw new ArgumentException("QualitÃ¤t nur bei Reservierung");
        object body=quality!=null?(object)new {action,botId,quality=new {preset=quality.Preset,framerate=quality.Framerate,bitrateKbps=quality.BitrateKbps}}:leaseId==null?(object)new {action,botId}:new {action,botId,leaseId};
        using var c=await Request(HttpMethod.Post,"reservation/challenge",body,ct);var ch=await Read(c,ct);string nonce=Token(ch,"nonce");
        string prefix=Hash(Encoding.UTF8.GetBytes(session));
        var expected=quality==null?$"ts6-live/lease/v1:{prefix}:{action}:{botId}:{leaseId??"-"}:{nonce}":$"ts6-live/lease/v2:{prefix}:{action}:{botId}:{leaseId??"-"}:{quality.Preset}:{quality.Framerate}:{quality.BitrateKbps}:{nonce}";
        var signature=Sign(expected,ch);
        return await Request(HttpMethod.Post,"reservation/execute",new {nonce,signature},ct);
    }
    public async Task<string> Reserve(int id,LiveQuality quality,CancellationToken ct){using var r=await Action("reserve",id,null,ct,quality);var j=await Read(r,ct);var q=j.GetProperty("quality");if(Str(q,"preset")!=quality.Preset||q.GetProperty("framerate").GetInt32()!=quality.Framerate||q.GetProperty("bitrateKbps").GetInt32()!=quality.BitrateKbps)throw new InvalidOperationException("Serverprofil stimmt nicht Ã¼berein");return Token(j,"leaseId");}
    public async Task<string> Publish(int id,string lease,CancellationToken ct){using var r=await Action("publish",id,lease,ct);var j=await Read(r,ct);if(Str(j,"path")!="test")throw new InvalidOperationException("Unerwarteter Publisher-Pfad");return Str(j,"publishToken");}
    public async Task Check(HttpResponseMessage r,CancellationToken ct){await Read(r,ct);}
    public async Task Logout(CancellationToken ct){try{if(session!=null){using var r=await Request(HttpMethod.Post,"auth/logout",null,ct);r.EnsureSuccessStatusCode();}}finally{session=null;}}
    public void Dispose(){http.Dispose();signer.Dispose();key.Dispose();}
}
