using System;
using System.Security.Cryptography;
using System.Text;

namespace TS6Live;

internal sealed class ServerSettings
{
    internal Uri ServerUri { get; }
    internal Uri ApiUri { get; }
    internal string Host => ServerUri.IdnHost;
    internal int HttpsPort => ServerUri.Port;
    internal int RtmpsPort { get; }
    internal string DeviceKeyName { get; }

    private ServerSettings(Uri serverUri, int rtmpsPort)
    {
        ServerUri = serverUri;
        ApiUri = new Uri(serverUri, "/api/live-streaming/");
        RtmpsPort = rtmpsPort;

        var identity = serverUri.GetLeftPart(UriPartial.Authority)
            .ToLowerInvariant();

        var hash = Convert.ToHexString(
            SHA256.HashData(Encoding.UTF8.GetBytes(identity)));

        DeviceKeyName = "TS6Live.Device.v1." + hash;
    }

    internal static ServerSettings Load()
    {
        var address = Environment.GetEnvironmentVariable(
            "TS6_LIVE_SERVER_URL");

        if (string.IsNullOrWhiteSpace(address))
            throw new InvalidOperationException(
                "TS6_LIVE_SERVER_URL is not configured.");

        if (!Uri.TryCreate(address.Trim(), UriKind.Absolute, out var uri)
            || uri.Scheme != Uri.UriSchemeHttps
            || string.IsNullOrEmpty(uri.Host)
            || !string.IsNullOrEmpty(uri.UserInfo)
            || !string.IsNullOrEmpty(uri.Query)
            || !string.IsNullOrEmpty(uri.Fragment)
            || uri.AbsolutePath != "/")
        {
            throw new InvalidOperationException(
                "A valid HTTPS server origin is required.");
        }

        int port = 1936;
        var configuredPort = Environment.GetEnvironmentVariable(
            "TS6_LIVE_RTMPS_PORT");

        if (!string.IsNullOrWhiteSpace(configuredPort)
            && (!int.TryParse(configuredPort, out port)
                || port < 1 || port > 65535))
        {
            throw new InvalidOperationException(
                "Invalid RTMPS port.");
        }

        return new ServerSettings(uri, port);
    }
}
