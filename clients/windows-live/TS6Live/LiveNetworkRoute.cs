using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Threading;
using System.Threading.Tasks;

namespace TS6Live;
// TS6_LIVE_NETWORK_V11: one pinned route per API instance.
internal sealed class LiveNetworkRoute {
    internal ServerSettings Settings { get; } public LiveNetworkRoute(ServerSettings settings){Settings=settings;} string Host => Settings.Host;
    internal sealed record Endpoint(IPAddress Local, IPAddress Remote);
    private Endpoint? selected;
    private readonly SemaphoreSlim mutex=new(1,1);
    internal Endpoint GetEndpoint()=>Volatile.Read(ref selected) ?? throw new InvalidOperationException("HTTPS-Netzwerkroute noch nicht ermittelt.");
    internal async ValueTask<Stream> ConnectHttpAsync(SocketsHttpConnectionContext context,CancellationToken ct){
        if(!string.Equals(context.DnsEndPoint.Host,Host,StringComparison.OrdinalIgnoreCase) || context.DnsEndPoint.Port!=Settings.HttpsPort)
            throw new InvalidOperationException("Unerwartetes HTTPS-Ziel.");
        await mutex.WaitAsync(ct).ConfigureAwait(false);
        try {
            var existing=Volatile.Read(ref selected);
            if(existing!=null) return new NetworkStream(await ConnectSocket(existing.Remote,existing.Local,ct).ConfigureAwait(false),true);
            var mode=Environment.GetEnvironmentVariable("TS6_LIVE_IP_FAMILY");
            if(mode!=null && mode!="4" && mode!="6" && mode!="auto")throw new InvalidOperationException("TS6_LIVE_IP_FAMILY: use 4, 6 or auto.");
            var addresses=await Dns.GetHostAddressesAsync(Host,ct).ConfigureAwait(false);
            // IPv4 preferred during rollout. Explicit 4 or 6 restricts the address family.
            var candidates=addresses.Where(a=> (a.AddressFamily==AddressFamily.InterNetwork && mode!="6") || (a.AddressFamily==AddressFamily.InterNetworkV6 && mode!="4")).OrderBy(a=>a.AddressFamily==AddressFamily.InterNetwork?0:1);
            Exception? last=null;
            foreach(var address in candidates){
                ct.ThrowIfCancellationRequested();
                using var attempt=CancellationTokenSource.CreateLinkedTokenSource(ct);
                attempt.CancelAfter(TimeSpan.FromSeconds(2));
                Socket? socket=null;
                try {
                    socket=await ConnectSocket(address,null,attempt.Token).ConfigureAwait(false);
                    var endpoint=new Endpoint(((IPEndPoint)socket.LocalEndPoint!).Address,address);
                    var stream=new NetworkStream(socket,true);
                    Volatile.Write(ref selected,endpoint);
                    return stream;
                }catch(Exception ex) when(ex is SocketException || ex is OperationCanceledException){
                    socket?.Dispose();ct.ThrowIfCancellationRequested();last=ex;
                }
            }
            throw new IOException("Keine passende HTTPS-Netzwerkroute erreichbar.",last);
        }finally{mutex.Release();}
    }
    private async Task<Socket> ConnectSocket(IPAddress remote,IPAddress? local,CancellationToken ct){
        var socket=new Socket(remote.AddressFamily,SocketType.Stream,ProtocolType.Tcp){NoDelay=true};
        try{
            if(local!=null)socket.Bind(new IPEndPoint(local,0));
            await socket.ConnectAsync(new IPEndPoint(remote,Settings.HttpsPort),ct).ConfigureAwait(false);
            return socket;
        }catch{socket.Dispose();throw;}
    }
}
