/*
 * MumbleBridge — локальный WebSocket → TLS-мост к Mumble.
 *
 * Зачем: браузер не умеет открывать TCP-соединение к Mumble. Мост принимает
 * WebSocket от mumble-web и прозрачно перекладывает байты в TLS-сокет сервера.
 * Одно WebSocket-соединение = один гость в эфире.
 *
 * Заодно мост отдаёт статическое приложение из своей папки, поэтому для запуска
 * не нужен ни Node, ни Python, ни отдельный веб-сервер.
 *
 * Сборка (Windows, .NET Framework 4.x):
 *   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:exe /out:MumbleBridge.exe MumbleBridge.cs
 */

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

internal static class MumbleBridge
{
    private const string WsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private const int MaxMessageSize = 1024 * 1024;

    private static string rootDir;
    private static bool rootExplicit;
    private static string bindHost = "127.0.0.1";
    private static int listenPort = 64739;
    private static string mumbleHost = "mumble.example.org";
    private static int mumblePort = 64738;
    private static int maxConnections = 200;
    private static bool openBrowser;
    private static int activeConnections;
    private static bool lanMode;
    private static bool miniMode;
    private static bool allowRemotePublish;
    private static string tlsPfxPath = "";
    private static string tlsPfxPassword = "";
    private static System.Security.Cryptography.X509Certificates.X509Certificate2 serverCertificate;
    private static string lastTlsError = "";
    private static string selectedChannel = "";
    private static int relayPort = 64740;
    private static bool relayEnabled = true;

    private static readonly object logLock = new object();

    private static readonly object broadcastLock = new object();
    private static readonly List<WsPeer> broadcastListeners = new List<WsPeer>();
    private static WsPeer broadcaster;
    private static int broadcastRate = 24000;
    private static int broadcastChannels = 1;
    private static DateTime broadcastStartedAt = DateTime.MinValue;
    private static long broadcastFrames;

    private static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        rootDir = AppDomain.CurrentDomain.BaseDirectory;

        if (!ParseArgs(args))
        {
            return 0;
        }

        /*
         * TLS-рукопожатие занимает поток пула. Если сервер не может его
         * завершить, дефолтного минимума потоков мало и новые соединения
         * начинают ждать. Поднимаем минимум заранее.
         */
        int workerThreads;
        int ioThreads;
        ThreadPool.GetMinThreads(out workerThreads, out ioThreads);
        ThreadPool.SetMinThreads(Math.Max(workerThreads, 32), Math.Max(ioThreads, 32));

        if (tlsPfxPath.Length > 0)
        {
            try
            {
#if NET
                /* .NET на Linux не умеет хранилище ключей Windows: грузим PFX
                   во временное хранилище процесса, иначе SslStream не получит ключ. */
                System.Security.Cryptography.X509Certificates.X509KeyStorageFlags keyFlags =
                    System.Security.Cryptography.X509Certificates.X509KeyStorageFlags.Exportable;

                keyFlags |= OperatingSystem.IsWindows()
                    ? System.Security.Cryptography.X509Certificates.X509KeyStorageFlags.MachineKeySet |
                      System.Security.Cryptography.X509Certificates.X509KeyStorageFlags.PersistKeySet
                    : System.Security.Cryptography.X509Certificates.X509KeyStorageFlags.EphemeralKeySet;
#else
                System.Security.Cryptography.X509Certificates.X509KeyStorageFlags keyFlags =
                    System.Security.Cryptography.X509Certificates.X509KeyStorageFlags.MachineKeySet |
                    System.Security.Cryptography.X509Certificates.X509KeyStorageFlags.PersistKeySet |
                    System.Security.Cryptography.X509Certificates.X509KeyStorageFlags.Exportable;
#endif
                serverCertificate = new System.Security.Cryptography.X509Certificates.X509Certificate2(
                    tlsPfxPath,
                    tlsPfxPassword,
                    keyFlags);
            }
            catch (Exception error)
            {
                Console.WriteLine("TLS certificate could not be loaded: " + error.Message);
            }
        }

        Console.WriteLine("MumbleBridge " + Version());
        Console.WriteLine("Mumble server : " + mumbleHost + ":" + mumblePort);
        Console.WriteLine("Static root   : " + rootDir);
        Console.WriteLine("Mode          : " + (miniMode ? "mini page only" : "full application"));
        Console.WriteLine("Publish       : " + (allowRemotePublish ? "allowed from any address" : "local network only"));
        Console.WriteLine("HTTPS/WSS     : " + (serverCertificate != null
            ? "enabled on the same port (auto-detect)"
            : "disabled (use --tls-pfx to enable)"));

        TcpListener listener;

        try
        {
            IPAddress address = ResolveBindAddress(bindHost);
            listener = new TcpListener(address, listenPort);
            listener.Start();
        }
        catch (SocketException error)
        {
            Console.WriteLine();
            Console.WriteLine("Port " + listenPort + " is already in use: " + error.Message);
            Console.WriteLine("Another MumbleBridge may already be running.");

            if (openBrowser)
            {
                OpenBrowser("http://" + BrowserHost() + ":" + listenPort + AppPath());
            }

            Console.WriteLine("Press Enter to close.");
            try { Console.ReadLine(); } catch (Exception) { }
            return 0;
        }

        Console.WriteLine("Listening     : http://" + BrowserHost() + ":" + listenPort + AppPath());
        Console.WriteLine("Health        : http://" + BrowserHost() + ":" + listenPort + "/health");

        if (relayEnabled)
        {
            Console.WriteLine("Radio MP3     : http://" + BrowserHost() + ":" + listenPort + "/stream.mp3");
            Console.WriteLine("Radio player  : http://" + BrowserHost() + ":" + listenPort + "/radio/");
        }

        if (lanMode)
        {
            string lanIp = FirstLanAddress();

            if (lanIp.Length > 0)
            {
                Console.WriteLine("LAN app       : http://" + lanIp + ":" + listenPort + AppPath());
                Console.WriteLine("Live page     : http://" + lanIp + ":" + listenPort + "/live/");
            }

            Console.WriteLine("Internet      : forward TCP port " + listenPort + " on the router to this PC.");
        }

        Console.WriteLine("Press Ctrl+C to stop.");
        Console.WriteLine();

        if (openBrowser)
        {
            OpenBrowser("http://" + BrowserHost() + ":" + listenPort + AppPath());
        }

        while (true)
        {
            TcpClient client;

            try
            {
                client = listener.AcceptTcpClient();
            }
            catch (Exception error)
            {
                Log("accept failed: " + error.Message);
                break;
            }

            ThreadPool.QueueUserWorkItem(SafeHandleClient, client);
        }

        return 0;
    }

    private static bool ParseArgs(string[] args)
    {
        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            string next = i + 1 < args.Length ? args[i + 1] : string.Empty;

            switch (arg.ToLowerInvariant())
            {
                case "--port":
                    if (!int.TryParse(next, out listenPort)) listenPort = 64739;
                    i++;
                    break;
                case "--host":
                case "--bind":
                    if (next.Length > 0) bindHost = next;
                    i++;
                    break;
                case "--mumble-host":
                    if (next.Length > 0) mumbleHost = next;
                    i++;
                    break;
                case "--mumble-port":
                    if (!int.TryParse(next, out mumblePort)) mumblePort = 64738;
                    i++;
                    break;
                case "--max-connections":
                    if (!int.TryParse(next, out maxConnections)) maxConnections = 200;
                    i++;
                    break;
                case "--root":
                    if (next.Length > 0)
                    {
                        rootDir = Path.GetFullPath(next);
                        rootExplicit = true;
                    }
                    i++;
                    break;
                case "--lan":
                    lanMode = true;
                    bindHost = "0.0.0.0";
                    break;
                case "--allow-remote-publish":
                    allowRemotePublish = true;
                    break;
                case "--relay-port":
                    if (int.TryParse(next, out relayPort) && relayPort > 0)
                    {
                        relayEnabled = true;
                    }
                    else
                    {
                        relayPort = 0;
                        relayEnabled = false;
                    }
                    i++;
                    break;
                case "--no-relay":
                    relayEnabled = false;
                    break;
                case "--tls-pfx":
                    if (next.Length > 0) tlsPfxPath = Path.GetFullPath(next);
                    i++;
                    break;
                case "--tls-pass":
                    if (next.Length > 0) tlsPfxPassword = next;
                    i++;
                    break;
                case "--mini":
                    miniMode = true;
                    break;
                case "--open":
                    openBrowser = true;
                    break;
                case "--no-browser":
                    openBrowser = false;
                    break;
                case "--help":
                case "-h":
                case "/?":
                    PrintHelp();
                    return false;
            }
        }

        if (!Directory.Exists(rootDir))
        {
            rootDir = AppDomain.CurrentDomain.BaseDirectory;
        }

        /*
         * Мост обычно лежит в подпапке gateway рядом с приложением.
         * Если index.html рядом с .exe нет, но он есть на уровень выше,
         * берём родительскую папку — так .exe запускается двойным щелчком
         * без параметров. Явный --root всегда главнее.
         */
        if (!rootExplicit && !File.Exists(Path.Combine(rootDir, "index.html")))
        {
            try
            {
                string here = Path.GetFullPath(rootDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string parent = Path.GetDirectoryName(here);
                if (parent != null && File.Exists(Path.Combine(parent, "index.html")))
                {
                    rootDir = parent;
                }
            }
            catch (Exception)
            {
                /* оставляем папку рядом с .exe */
            }
        }

        if (bindHost != "127.0.0.1" && bindHost != "localhost" && bindHost != "::1")
        {
            Console.WriteLine("WARNING: bridge is exposed beyond this computer.");
        }

        return true;
    }

    private static void PrintHelp()
    {
        Console.WriteLine("MumbleBridge — WebSocket to Mumble bridge and static file server.");
        Console.WriteLine();
        Console.WriteLine("  --port N              listen port (default 64739)");
        Console.WriteLine("  --host ADDR           bind address (default 127.0.0.1)");
        Console.WriteLine("  --mumble-host NAME    Mumble host (default mumble.example.org)");
        Console.WriteLine("  --mumble-port N       Mumble TLS port (default 64738)");
        Console.WriteLine("  --root DIR            static application folder");
        Console.WriteLine("  --lan                 listen on all interfaces (LAN broadcast)");
        Console.WriteLine("  --mini                serve only the compact phone page");
        Console.WriteLine("  --allow-remote-publish  let other LAN/internet PCs start a broadcast");
        Console.WriteLine("  --tls-pfx FILE        PFX certificate; enables HTTPS/WSS on the same port");
        Console.WriteLine("  --tls-pass PASS       password for the PFX certificate");
        Console.WriteLine("  --open                open the app in the default browser");
        Console.WriteLine("  --no-browser          do not open a browser");
        Console.WriteLine("  --max-connections N   simultaneous guests (default 200)");
        Console.WriteLine("  --relay-port N        local MP3 relay port for /stream.mp3 (default 64740)");
        Console.WriteLine("  --no-relay            disable the /stream.mp3 proxy");
    }

    private static string Version()
    {
        return "1.7";
    }

    private static string[] LanAddresses()
    {
        List<string> addresses = new List<string>();

        try
        {
            NetworkInterface[] interfaces = NetworkInterface.GetAllNetworkInterfaces();

            foreach (NetworkInterface card in interfaces)
            {
                if (card.OperationalStatus != OperationalStatus.Up) continue;
                if (card.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;

                UnicastIPAddressInformationCollection unicast = card.GetIPProperties().UnicastAddresses;

                foreach (UnicastIPAddressInformation entry in unicast)
                {
                    if (entry.Address.AddressFamily != AddressFamily.InterNetwork) continue;

                    string ip = entry.Address.ToString();
                    if (ip.StartsWith("169.254.")) continue;
                    if (!addresses.Contains(ip)) addresses.Add(ip);
                }
            }
        }
        catch (Exception)
        {
            /* сетевые интерфейсы могут быть недоступны */
        }

        return addresses.ToArray();
    }

    private static string FirstLanAddress()
    {
        string[] addresses = LanAddresses();
        return addresses.Length > 0 ? addresses[0] : string.Empty;
    }

    private static IPAddress ResolveBindAddress(string value)
    {
        if (value == "localhost") return IPAddress.Loopback;
        if (value == "::1") return IPAddress.IPv6Loopback;

        IPAddress parsed;
        if (IPAddress.TryParse(value, out parsed)) return parsed;

        return IPAddress.Loopback;
    }

    private static string BrowserHost()
    {
        return bindHost == "0.0.0.0" || bindHost == "::" ? "127.0.0.1" : bindHost;
    }

    private static string AppPath()
    {
        return miniMode ? "/mini.html" : "/";
    }

    private static void OpenBrowser(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = url,
                UseShellExecute = true
            });
        }
        catch (Exception error)
        {
            Console.WriteLine("Could not open the browser: " + error.Message);
            Console.WriteLine("Open this address manually: " + url);
        }
    }

    private static void Log(string message)
    {
        string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + "  " + message;

        try
        {
            Console.WriteLine(line);
        }
        catch (Exception)
        {
            /* консоль могла закрыться — работаем дальше */
        }

        try
        {
            lock (logLock)
            {
                string path = Path.Combine(rootDir, "bridge.log");
                FileInfo info = new FileInfo(path);

                if (info.Exists && info.Length > 2 * 1024 * 1024)
                {
                    File.Delete(path);
                }

                File.AppendAllText(path, line + Environment.NewLine, Encoding.UTF8);
            }
        }
        catch (Exception)
        {
            /* журнал не критичен */
        }
    }

    /*
     * Необработанное исключение в потоке пула завершает весь процесс,
     * поэтому каждая обработка соединения дополнительно обёрнута.
     */
    private static void SafeHandleClient(object state)
    {
        try
        {
            HandleClient(state);
        }
        catch (Exception error)
        {
            Log("connection handler failed: " + error.Message);
        }
    }

    /*
     * На одном порту живут и HTTP, и HTTPS. Первый байт TLS-записи —
     * 0x16 (handshake), первый байт HTTP-запроса — буква метода.
     * Поэтому тип соединения определяется без второго порта и без
     * изменения проброса на роутере.
     */
    private static Stream OpenClientStream(TcpClient client)
    {
        NetworkStream raw = client.GetStream();

        try
        {
            byte[] peek = new byte[1];
            int read = client.Client.Receive(peek, 1, SocketFlags.Peek);

            if (read == 1 && peek[0] == 0x16)
            {
                if (serverCertificate == null)
                {
                    lastTlsError = "TLS connection rejected: no --tls-pfx certificate";
                    Log(lastTlsError);
                    try { client.Close(); } catch (Exception) { }
                    return null;
                }

                SslStream tls = new SslStream(raw, false);

                try
                {
                    raw.ReadTimeout = 15000;
                    raw.WriteTimeout = 15000;
                    tls.AuthenticateAsServer(serverCertificate, false, SslProtocols.Tls12, false);
                }
                catch (Exception error)
                {
                    lastTlsError = error.GetType().Name + ": " + error.Message;
                    Log("TLS handshake failed: " + lastTlsError);
                    try { client.Close(); } catch (Exception) { }
                    return null;
                }
                finally
                {
                    try { raw.ReadTimeout = 0; raw.WriteTimeout = 0; }
                    catch (Exception) { }
                }

                tls.ReadTimeout = 30000;
                tls.WriteTimeout = 15000;
                return tls;
            }
        }
        catch (Exception error)
        {
            lastTlsError = error.GetType().Name + ": " + error.Message;
            Log("TLS handshake failed: " + lastTlsError);
            try { client.Close(); } catch (Exception) { }
            return null;
        }

        return raw;
    }

    /* ── HTTP ─────────────────────────────────────────────── */

    private static void HandleClient(object state)
    {
        TcpClient client = (TcpClient)state;

        try
        {
            client.NoDelay = true;
            client.SendTimeout = 10000;
            client.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.KeepAlive, true);

            Stream stream = OpenClientStream(client);

            if (stream == null)
            {
                return;
            }

            using (stream)
            {
                byte[] leftover;
                string headers = ReadHeaders(stream, out leftover);

                if (headers == null)
                {
                    return;
                }

                string[] lines = headers.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                string requestLine = lines.Length > 0 ? lines[0] : string.Empty;
                string[] requestParts = requestLine.Split(' ');
                string method = requestParts.Length > 0 ? requestParts[0].ToUpperInvariant() : "GET";
                string rawPath = requestParts.Length > 1 ? requestParts[1] : "/";

                Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

                for (int i = 1; i < lines.Length; i++)
                {
                    int colon = lines[i].IndexOf(':');
                    if (colon <= 0) continue;
                    map[lines[i].Substring(0, colon).Trim()] = lines[i].Substring(colon + 1).Trim();
                }

                string path = rawPath.Split('?')[0];
                Dictionary<string, string> query = ParseQuery(rawPath);

                if (method == "GET" && path == "/health")
                {
                    byte[] body = Encoding.UTF8.GetBytes(HealthJson());
                    WriteHttp(stream, 200, "OK", "application/json; charset=utf-8", body, false, true);
                    return;
                }

                if (method == "GET" && (path == "/control" || path == "/select"))
                {
                    string requested;

                    if (query.TryGetValue("channel", out requested))
                    {
                        SetSelectedChannel(requested);
                    }

                    byte[] body = Encoding.UTF8.GetBytes(ControlJson());
                    WriteHttp(stream, 200, "OK", "application/json; charset=utf-8", body, false, true);
                    return;
                }

                if (method == "OPTIONS")
                {
                    WriteHttp(stream, 204, "No Content", "text/plain; charset=utf-8", new byte[0], false, true);
                    return;
                }

                string upgrade = Header(map, "Upgrade");

                if (method == "GET" && string.Equals(upgrade, "websocket", StringComparison.OrdinalIgnoreCase))
                {
                    if (path == "/publish")
                    {
                        HandlePublish(client, stream, map, query);
                        return;
                    }

                    if (path == "/listen")
                    {
                        HandleListen(client, stream, map, query);
                        return;
                    }

                    HandleWebSocket(client, stream, map, leftover);
                    return;
                }

                if ((method == "GET" || method == "HEAD") && path.StartsWith("/icecast/", StringComparison.OrdinalIgnoreCase))
                {
                    if (method == "HEAD")
                    {
                        WriteHttp(stream, 200, "OK", "audio/mpeg", new byte[0], true, true);
                    }
                    else
                    {
                        ProxyIcecast(stream, path.Substring("/icecast".Length));
                    }
                    return;
                }

                if ((method == "GET" || method == "HEAD") && relayEnabled && IsRelayPath(path))
                {
                    if (method == "HEAD")
                    {
                        string contentType = IsRelayStreamPath(path) ? "audio/mpeg" : "text/html; charset=utf-8";
                        WriteHttp(stream, 200, "OK", contentType, new byte[0], true, true);
                    }
                    else
                    {
                        ProxyRelay(stream, RelayUpstreamPath(path));
                    }
                    return;
                }

                if (method == "GET" || method == "HEAD")
                {
                    ServeStatic(stream, rawPath, method == "HEAD");
                    return;
                }

                WriteText(stream, 405, "Method Not Allowed", "Method not allowed");
            }
        }
        catch (Exception error)
        {
            Log("client error: " + error.Message);
        }
        finally
        {
            try { client.Close(); } catch (Exception) { }
        }
    }

    private static string Header(Dictionary<string, string> map, string name)
    {
        string value;
        return map.TryGetValue(name, out value) ? value : string.Empty;
    }

    private static Dictionary<string, string> ParseQuery(string rawPath)
    {
        Dictionary<string, string> query = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        int mark = rawPath.IndexOf('?');

        if (mark < 0 || mark == rawPath.Length - 1) return query;

        string[] pairs = rawPath.Substring(mark + 1).Split('&');

        foreach (string pair in pairs)
        {
            if (pair.Length == 0) continue;

            string[] parts = pair.Split(new char[] { '=' }, 2);
            string name = UnescapeQuery(parts[0]);
            string value = parts.Length > 1 ? UnescapeQuery(parts[1]) : string.Empty;

            if (name.Length > 0) query[name] = value;
        }

        return query;
    }

    private static bool MiniRequested(string rawPath)
    {
        string value;

        if (!ParseQuery(rawPath).TryGetValue("mini", out value)) return false;

        value = value.Trim().ToLowerInvariant();
        return value.Length == 0 || value == "1" || value == "true" || value == "yes";
    }

    private static string UnescapeQuery(string value)
    {
        try
        {
            return Uri.UnescapeDataString(value.Replace("+", " "));
        }
        catch (Exception)
        {
            return value;
        }
    }

    private static string HealthJson()
    {
        bool active;
        int listeners;
        int rate;
        int channels;
        DateTime started;
        string channel;

        lock (broadcastLock)
        {
            active = broadcaster != null;
            listeners = broadcastListeners.Count;
            rate = broadcastRate;
            channels = broadcastChannels;
            started = broadcastStartedAt;
            channel = selectedChannel;
        }

        StringBuilder lan = new StringBuilder();
        string[] addresses = LanAddresses();

        for (int i = 0; i < addresses.Length; i++)
        {
            if (i > 0) lan.Append(',');
            lan.Append('"').Append(JsonEscape(addresses[i])).Append('"');
        }

        int uptime = active
            ? (int)Math.Max(0, (DateTime.UtcNow - started).TotalSeconds)
            : 0;

        return "{\"ok\":true," +
            "\"mumble\":{\"host\":\"" + JsonEscape(mumbleHost) + "\",\"port\":" + mumblePort + "}," +
            "\"connections\":" + Thread.VolatileRead(ref activeConnections) + "," +
            "\"maxConnections\":" + maxConnections + "," +
            "\"version\":\"" + Version() + "\"," +
            "\"lan\":[" + lan + "]," +
            "\"port\":" + listenPort + "," +
            "\"secure\":" + (serverCertificate != null ? "true" : "false") + "," +
            "\"tlsError\":\"" + JsonEscape(lastTlsError) + "\"," +
            "\"channel\":\"" + JsonEscape(channel) + "\"," +
            "\"publish\":\"" + (allowRemotePublish ? "open" : "local") + "\"," +
            "\"broadcast\":{\"active\":" + (active ? "true" : "false") +
                ",\"listeners\":" + listeners +
                ",\"sampleRate\":" + rate +
                ",\"channels\":" + channels +
                ",\"uptime\":" + uptime +
                ",\"frames\":" + Interlocked.Read(ref broadcastFrames) +
            "}}";
    }

    private static string JsonEscape(string value)
    {
        return (value ?? string.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    private static string ControlJson()
    {
        bool active;
        int listeners;
        string channel;

        lock (broadcastLock)
        {
            active = broadcaster != null;
            listeners = broadcastListeners.Count;
            channel = selectedChannel;
        }

        return "{\"ok\":true,\"channel\":\"" + JsonEscape(channel) + "\"" +
            ",\"broadcast\":" + (active ? "true" : "false") +
            ",\"listeners\":" + listeners + "}";
    }

    private static void SetSelectedChannel(string value)
    {
        value = (value ?? string.Empty).Trim();

        if (value.Length > 128) value = value.Substring(0, 128);

        bool changed;
        WsPeer publisher;

        lock (broadcastLock)
        {
            changed = selectedChannel != value;
            if (changed) selectedChannel = value;
            publisher = broadcaster;
        }

        if (!changed) return;

        Log("selected channel: " + (value.Length == 0 ? "(none)" : value));

        if (publisher != null && !publisher.Closed)
        {
            publisher.SendText("{\"type\":\"channel\",\"channel\":\"" + JsonEscape(value) + "\"}");
        }
    }

    /* ── MP3-релей: /stream.mp3 и /radio/ проксируются на локальный Node-релей ── */

    private static bool IsRelayStreamPath(string path)
    {
        return path == "/stream.mp3" || path == "/stream" || path == "/radio/stream.mp3";
    }

    private static bool IsRelayPath(string path)
    {
        return IsRelayStreamPath(path)
            || path == "/radio" || path == "/radio/"
            || path == "/status.json" || path == "/radio/status.json";
    }

    private static string RelayUpstreamPath(string path)
    {
        if (IsRelayStreamPath(path)) return "/stream.mp3";
        if (path == "/status.json" || path == "/radio/status.json") return "/status.json";
        return "/";
    }

    private static void ProxyRelay(Stream client, string upstreamPath)
    {
        TcpClient upstream = new TcpClient();

        try
        {
            upstream.NoDelay = true;
            IAsyncResult connecting = upstream.BeginConnect(IPAddress.Loopback, relayPort, null, null);

            if (!connecting.AsyncWaitHandle.WaitOne(3000, false))
            {
                upstream.Close();
                WriteText(client, 502, "Bad Gateway", "Radio relay is not running");
                return;
            }

            upstream.EndConnect(connecting);
            upstream.ReceiveTimeout = 0;
            upstream.SendTimeout = 10000;

            using (NetworkStream net = upstream.GetStream())
            {
                byte[] request = Encoding.ASCII.GetBytes(
                    "GET " + upstreamPath + " HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:" + relayPort + "\r\n" +
                    "Connection: close\r\n" +
                    "User-Agent: MumbleBridge/" + Version() + "\r\n\r\n");

                net.Write(request, 0, request.Length);
                net.Flush();

                byte[] buffer = new byte[16384];
                int read;

                while ((read = net.Read(buffer, 0, buffer.Length)) > 0)
                {
                    client.Write(buffer, 0, read);
                    client.Flush();
                }
            }
        }
        catch (Exception error)
        {
            Log("relay proxy: " + error.Message);
        }
        finally
        {
            try { upstream.Close(); } catch (Exception) { }
        }
    }

    /* ── Внешний Icecast «РадиоДивизион» (порт 8000) ────────────────
       Прямая ссылка http://radio.example.org:8000/stream.mp3 не работает на
       HTTPS-странице: браузер блокирует mixed content. Поэтому тот же
       поток отдаётся через TLS моста по пути /icecast/stream.mp3. */

    private const string IcecastHost = "radio.example.org";
    private const int IcecastPort = 8000;

    private static void ProxyIcecast(Stream client, string upstreamPath)
    {
        TcpClient upstream = new TcpClient();

        try
        {
            upstream.NoDelay = true;
            IAsyncResult connecting = upstream.BeginConnect(IcecastHost, IcecastPort, null, null);

            if (!connecting.AsyncWaitHandle.WaitOne(5000, false))
            {
                upstream.Close();
                WriteText(client, 504, "Gateway Timeout", "Icecast is not responding");
                return;
            }

            upstream.EndConnect(connecting);
            upstream.ReceiveTimeout = 0;
            upstream.SendTimeout = 10000;

            using (NetworkStream net = upstream.GetStream())
            {
                byte[] request = Encoding.ASCII.GetBytes(
                    "GET " + upstreamPath + " HTTP/1.1\r\n" +
                    "Host: " + IcecastHost + ":" + IcecastPort + "\r\n" +
                    "Connection: close\r\n" +
                    "User-Agent: MumbleBridge/" + Version() + "\r\n\r\n");

                net.Write(request, 0, request.Length);
                net.Flush();

                byte[] buffer = new byte[16384];
                int read;

                while ((read = net.Read(buffer, 0, buffer.Length)) > 0)
                {
                    client.Write(buffer, 0, read);
                    client.Flush();
                }
            }
        }
        catch (Exception error)
        {
            Log("icecast proxy: " + error.Message);
        }
        finally
        {
            try { upstream.Close(); } catch (Exception) { }
        }
    }

    private static string ReadHeaders(Stream stream, out byte[] leftover)
    {
        MemoryStream buffer = new MemoryStream();
        byte[] chunk = new byte[4096];

        while (buffer.Length < 32768)
        {
            int read;

            try
            {
                read = stream.Read(chunk, 0, chunk.Length);
            }
            catch (IOException)
            {
                break;
            }

            if (read <= 0) break;

            buffer.Write(chunk, 0, read);
            byte[] data = buffer.GetBuffer();
            int end = FindHeaderEnd(data, (int)buffer.Length);

            if (end >= 0)
            {
                string headers = Encoding.ASCII.GetString(data, 0, end);
                int restStart = end + 4;
                int restLength = (int)buffer.Length - restStart;
                leftover = new byte[restLength];

                if (restLength > 0)
                {
                    Array.Copy(data, restStart, leftover, 0, restLength);
                }

                return headers;
            }
        }

        leftover = new byte[0];
        return null;
    }

    private static int FindHeaderEnd(byte[] data, int length)
    {
        for (int i = 0; i + 3 < length; i++)
        {
            if (data[i] == 13 && data[i + 1] == 10 && data[i + 2] == 13 && data[i + 3] == 10)
            {
                return i;
            }
        }

        return -1;
    }

    private static void WriteText(Stream stream, int status, string reason, string text)
    {
        byte[] body = Encoding.UTF8.GetBytes(text);
        WriteHttp(stream, status, reason, "text/plain; charset=utf-8", body, false, true);
    }

    private static void WriteRedirect(Stream stream, string location)
    {
        StringBuilder headers = new StringBuilder();
        headers.Append("HTTP/1.1 302 Found\r\n");
        headers.Append("Location: ").Append(location).Append("\r\n");
        headers.Append("Content-Length: 0\r\n");
        headers.Append("Cache-Control: no-cache\r\n");
        headers.Append("Connection: close\r\n");
        headers.Append("\r\n");

        byte[] head = Encoding.ASCII.GetBytes(headers.ToString());
        stream.Write(head, 0, head.Length);
        stream.Flush();
    }

    private static void WriteHttp(Stream stream, int status, string reason, string contentType, byte[] body, bool headOnly, bool cors)
    {
        StringBuilder headers = new StringBuilder();
        headers.Append("HTTP/1.1 ").Append(status).Append(' ').Append(reason).Append("\r\n");
        headers.Append("Content-Type: ").Append(contentType).Append("\r\n");
        headers.Append("Content-Length: ").Append(body.Length).Append("\r\n");
        headers.Append("Cache-Control: no-cache\r\n");
        headers.Append("X-Content-Type-Options: nosniff\r\n");
        headers.Append("Connection: close\r\n");

        if (cors)
        {
            headers.Append("Access-Control-Allow-Origin: *\r\n");
            headers.Append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
        }

        headers.Append("\r\n");

        byte[] head = Encoding.ASCII.GetBytes(headers.ToString());
        stream.Write(head, 0, head.Length);

        if (!headOnly && body.Length > 0)
        {
            stream.Write(body, 0, body.Length);
        }

        stream.Flush();
    }

    /* ── Статические файлы ───────────────────────────────── */

    private static void ServeStatic(Stream stream, string rawPath, bool headOnly)
    {
        string path = rawPath;
        int queryMark = path.IndexOf('?');

        if (queryMark >= 0) path = path.Substring(0, queryMark);

        // Страница слушателя: /live без слэша тоже открывает live/index.html.
        if (path == "/live") path = "/live/";
        if (path == "/mini") path = "/mini.html";

        try
        {
            path = Uri.UnescapeDataString(path);
        }
        catch (Exception)
        {
            /* оставляем путь как есть */
        }

        path = path.Replace('/', Path.DirectorySeparatorChar);
        if (path.Length > 0 && path[0] == Path.DirectorySeparatorChar) path = path.Substring(1);

        if (path.Length == 0) path = "index.html";

        string full;

        try
        {
            full = Path.GetFullPath(Path.Combine(rootDir, path));
        }
        catch (Exception)
        {
            WriteText(stream, 400, "Bad Request", "Bad path");
            return;
        }

        string rootFull = Path.GetFullPath(rootDir);
        if (!rootFull.EndsWith(Path.DirectorySeparatorChar.ToString()))
        {
            rootFull += Path.DirectorySeparatorChar;
        }

        if (!full.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase))
        {
            WriteText(stream, 403, "Forbidden", "Forbidden");
            return;
        }

        if (Directory.Exists(full))
        {
            full = Path.Combine(full, "index.html");
        }

        /*
         * В мини-режиме любой вариант корня без ?mini=1 уводит на компактную
         * страницу: открыть полную версию через этот мост нельзя.
         */
        string indexFull = Path.GetFullPath(Path.Combine(rootDir, "index.html"));

        if (miniMode && string.Equals(full, indexFull, StringComparison.OrdinalIgnoreCase) && !MiniRequested(rawPath))
        {
            WriteRedirect(stream, "/mini.html");
            return;
        }

        if (!File.Exists(full))
        {
            WriteText(stream, 404, "Not Found", "Not found");
            return;
        }

        long length;

        using (FileStream file = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            length = file.Length;
        }

        StringBuilder headers = new StringBuilder();
        headers.Append("HTTP/1.1 200 OK\r\n");
        headers.Append("Content-Type: ").Append(MimeType(full)).Append("\r\n");
        headers.Append("Content-Length: ").Append(length).Append("\r\n");
        headers.Append("Cache-Control: no-cache\r\n");
        headers.Append("X-Content-Type-Options: nosniff\r\n");
        headers.Append("Accept-Ranges: none\r\n");
        headers.Append("Connection: close\r\n");
        headers.Append("\r\n");

        byte[] head = Encoding.ASCII.GetBytes(headers.ToString());
        stream.Write(head, 0, head.Length);

        if (headOnly)
        {
            stream.Flush();
            return;
        }

        using (FileStream file = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            byte[] buffer = new byte[64 * 1024];
            int read;

            while ((read = file.Read(buffer, 0, buffer.Length)) > 0)
            {
                stream.Write(buffer, 0, read);
            }
        }

        stream.Flush();
    }

    private static string MimeType(string path)
    {
        string ext = Path.GetExtension(path).ToLowerInvariant();

        switch (ext)
        {
            case ".html":
            case ".htm": return "text/html; charset=utf-8";
            case ".css": return "text/css; charset=utf-8";
            case ".js": return "application/javascript; charset=utf-8";
            case ".json": return "application/json; charset=utf-8";
            case ".webmanifest": return "application/manifest+json; charset=utf-8";
            case ".svg": return "image/svg+xml";
            case ".png": return "image/png";
            case ".jpg":
            case ".jpeg": return "image/jpeg";
            case ".gif": return "image/gif";
            case ".webp": return "image/webp";
            case ".ico": return "image/x-icon";
            case ".xml": return "application/xml";
            case ".txt": return "text/plain; charset=utf-8";
            case ".woff": return "font/woff";
            case ".woff2": return "font/woff2";
            case ".pdf": return "application/pdf";
            case ".mp3": return "audio/mpeg";
            case ".ogg": return "audio/ogg";
            case ".wasm": return "application/wasm";
            case ".exe": return "application/octet-stream";
            default: return "application/octet-stream";
        }
    }

    /* ── WebSocket → Mumble ───────────────────────────────── */

    private static bool AcceptWebSocket(Stream stream, Dictionary<string, string> map)
    {
        string key = Header(map, "Sec-WebSocket-Key");
        string version = Header(map, "Sec-WebSocket-Version");

        if (key.Length == 0 || version != "13")
        {
            WriteText(stream, 400, "Bad Request", "Invalid WebSocket handshake");
            return false;
        }

        string accept;
        using (SHA1 sha = SHA1.Create())
        {
            accept = Convert.ToBase64String(sha.ComputeHash(Encoding.ASCII.GetBytes(key + WsGuid)));
        }

        string requested = Header(map, "Sec-WebSocket-Protocol");
        string protocol = requested.Split(',')[0].Trim();

        StringBuilder response = new StringBuilder();
        response.Append("HTTP/1.1 101 Switching Protocols\r\n");
        response.Append("Upgrade: websocket\r\n");
        response.Append("Connection: Upgrade\r\n");
        response.Append("Sec-WebSocket-Accept: ").Append(accept).Append("\r\n");

        if (protocol.Length > 0)
        {
            response.Append("Sec-WebSocket-Protocol: ").Append(protocol).Append("\r\n");
        }

        response.Append("\r\n");

        byte[] responseBytes = Encoding.ASCII.GetBytes(response.ToString());
        stream.Write(responseBytes, 0, responseBytes.Length);
        stream.Flush();

        return true;
    }

    private static void HandleWebSocket(TcpClient client, Stream stream, Dictionary<string, string> map, byte[] leftover)
    {
        if (Thread.VolatileRead(ref activeConnections) >= maxConnections)
        {
            WriteText(stream, 503, "Service Unavailable", "Too many connections");
            return;
        }

        if (!AcceptWebSocket(stream, map))
        {
            return;
        }

        Interlocked.Increment(ref activeConnections);
        Log("websocket open " + client.Client.RemoteEndPoint + " active=" + Thread.VolatileRead(ref activeConnections));

        PrefixStream wsStream = new PrefixStream(leftover, stream);
        TcpClient mumbleClient = null;
        SslStream tls = null;

        try
        {
            mumbleClient = new TcpClient();
            mumbleClient.NoDelay = true;
            mumbleClient.Connect(mumbleHost, mumblePort);
            mumbleClient.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.KeepAlive, true);

            tls = new SslStream(mumbleClient.GetStream(), false, AcceptAnyCertificate);
            tls.AuthenticateAsClient(mumbleHost, null, SslProtocols.Tls12, false);
            tls.Flush();

            Log("mumble tls connected " + mumbleHost + ":" + mumblePort);

            Proxy proxy = new Proxy(wsStream, stream, tls, mumbleClient, client);

            Thread upstream = new Thread(delegate ()
            {
                try
                {
                    proxy.PumpClientToMumble();
                }
                catch (Exception error)
                {
                    Log("upstream pump failed: " + error.Message);
                }
            });
            upstream.IsBackground = true;
            upstream.Name = "ws-to-mumble";
            upstream.Start();

            proxy.PumpMumbleToClient();
            proxy.Close();
        }
        catch (Exception error)
        {
            Log("bridge error: " + error.Message);
        }
        finally
        {
            try { if (tls != null) tls.Close(); } catch (Exception) { }
            try { if (mumbleClient != null) mumbleClient.Close(); } catch (Exception) { }
            Interlocked.Decrement(ref activeConnections);
            Log("websocket closed active=" + Thread.VolatileRead(ref activeConnections));
        }
    }

    private static bool AcceptAnyCertificate(object sender, System.Security.Cryptography.X509Certificates.X509Certificate certificate, System.Security.Cryptography.X509Certificates.X509Chain chain, SslPolicyErrors errors)
    {
        return true;
    }

    /* ── Трансляция: /publish → /listen ───────────────────── */

    private static void HandlePublish(TcpClient client, Stream stream, Dictionary<string, string> map, Dictionary<string, string> query)
    {
        IPEndPoint remote = client.Client.RemoteEndPoint as IPEndPoint;

        if (!allowRemotePublish && (remote == null || !IsLocalOrPrivate(remote.Address)))
        {
            WriteText(stream, 403, "Forbidden", "Broadcast publishing is allowed from the local network only");
            return;
        }

        if (!AcceptWebSocket(stream, map))
        {
            return;
        }

        /* Издатель присылает звук не непрерывно: в тишине между
           пакетами 30-секундный таймаут чтения закрывал бы трансляцию.
           Для WebSocket он не нужен — мёртвое соединение обнаружится
           при первой же записи. */
        try { stream.ReadTimeout = System.Threading.Timeout.Infinite; } catch (Exception) { }

        WsPeer peer = new WsPeer(client, stream, "publisher");
        bool busy;

        lock (broadcastLock)
        {
            busy = broadcaster != null;
        }

        if (busy)
        {
            peer.SendText("{\"type\":\"error\",\"message\":\"broadcast already active\"}");
            peer.SendClose(1013);
            peer.Close();
            return;
        }

        string requestedChannel;

        if (query.TryGetValue("channel", out requestedChannel) && requestedChannel.Trim().Length > 0)
        {
            SetSelectedChannel(requestedChannel);
        }

        int rate = ParseInt(query, "rate", 24000);
        int channels = ParseInt(query, "ch", 1);

        if (rate < 8000) rate = 8000;
        if (rate > 48000) rate = 48000;
        if (channels < 1) channels = 1;
        if (channels > 2) channels = 2;

        lock (broadcastLock)
        {
            broadcaster = peer;
            broadcastRate = rate;
            broadcastChannels = channels;
            broadcastStartedAt = DateTime.UtcNow;
            broadcastFrames = 0;
        }

        Log("broadcast started " + rate + " Hz, " + channels + " ch, from " + (remote == null ? "?" : remote.Address.ToString()));
        NotifyStreamState();
        NotifyCounts();

        try
        {
            while (!peer.Closed)
            {
                int opcode;
                byte[] payload;

                if (!ReadClientFrame(stream, out opcode, out payload)) break;

                if (opcode == 0x8)
                {
                    peer.SendFrame(0x8, payload, payload.Length);
                    break;
                }

                if (opcode == 0x9)
                {
                    peer.SendFrame(0xA, payload, payload.Length);
                    continue;
                }

                if (opcode == 0x2 && payload.Length > 0)
                {
                    HubBroadcast(payload, payload.Length);
                }
            }
        }
        catch (Exception error)
        {
            if (!peer.Closed) Log("publish error: " + error.Message);
        }
        finally
        {
            bool wasPublisher = false;

            lock (broadcastLock)
            {
                if (broadcaster == peer)
                {
                    broadcaster = null;
                    wasPublisher = true;
                }
            }

            if (wasPublisher)
            {
                Log("broadcast stopped");
                NotifyStreamState();
            }

            NotifyCounts();
            peer.Close();
        }
    }

    private static void HandleListen(TcpClient client, Stream stream, Dictionary<string, string> map, Dictionary<string, string> query)
    {
        if (!AcceptWebSocket(stream, map))
        {
            return;
        }

        /* Слушатель только принимает поток и ничего не отправляет.
           30-секундный таймаут чтения закрывал соединение, как только
           браузер молчал дольше тридцати секунд; после этого плеер
           показывал «нет связи» и переподключался. */
        try { stream.ReadTimeout = System.Threading.Timeout.Infinite; } catch (Exception) { }

        string requestedChannel;

        if (query.TryGetValue("channel", out requestedChannel) && requestedChannel.Trim().Length > 0)
        {
            SetSelectedChannel(requestedChannel);
        }

        WsPeer peer = new WsPeer(client, stream, "listener");
        bool active;
        int rate;
        int channels;
        int count;
        string channel;

        lock (broadcastLock)
        {
            count = broadcastListeners.Count;
        }

        if (count >= maxConnections)
        {
            peer.SendText("{\"type\":\"error\",\"message\":\"too many listeners\"}");
            peer.SendClose(1013);
            peer.Close();
            return;
        }

        lock (broadcastLock)
        {
            active = broadcaster != null;
            rate = broadcastRate;
            channels = broadcastChannels;
            channel = selectedChannel;
            broadcastListeners.Add(peer);
        }

        if (active)
        {
            peer.SendText("{\"type\":\"stream\",\"format\":\"pcm-s16le\",\"sampleRate\":" + rate +
                ",\"channels\":" + channels + ",\"channel\":\"" + JsonEscape(channel) + "\"}");
        }
        else
        {
            peer.SendText("{\"type\":\"idle\",\"channel\":\"" + JsonEscape(channel) + "\"}");
        }

        Log("listener joined " + (client.Client.RemoteEndPoint == null ? "?" : client.Client.RemoteEndPoint.ToString()));
        NotifyCounts();

        try
        {
            while (!peer.Closed)
            {
                int opcode;
                byte[] payload;

                if (!ReadClientFrame(stream, out opcode, out payload)) break;

                if (opcode == 0x8)
                {
                    peer.SendFrame(0x8, payload, payload.Length);
                    break;
                }

                if (opcode == 0x9)
                {
                    peer.SendFrame(0xA, payload, payload.Length);
                }
            }
        }
        catch (Exception)
        {
            /* слушатель закрыл вкладку */
        }
        finally
        {
            RemoveListener(peer);
        }
    }

    private static void HubBroadcast(byte[] data, int count)
    {
        WsPeer[] peers;

        lock (broadcastLock)
        {
            broadcastFrames++;
            if (broadcastListeners.Count == 0) return;
            peers = broadcastListeners.ToArray();
        }

        for (int i = 0; i < peers.Length; i++)
        {
            if (!peers[i].SendBinary(data, count))
            {
                RemoveListener(peers[i]);
            }
        }
    }

    private static void RemoveListener(WsPeer peer)
    {
        bool removed;

        lock (broadcastLock)
        {
            removed = broadcastListeners.Remove(peer);
        }

        if (!removed) return;

        peer.Close();
        Log("listener left");
        NotifyCounts();
    }

    private static void NotifyCounts()
    {
        WsPeer[] peers;
        WsPeer publisher;
        int count;

        lock (broadcastLock)
        {
            peers = broadcastListeners.ToArray();
            publisher = broadcaster;
            count = peers.Length;
        }

        string json = "{\"type\":\"listeners\",\"count\":" + count + "}";

        if (publisher != null && !publisher.Closed)
        {
            publisher.SendText(json);
        }

        for (int i = 0; i < peers.Length; i++)
        {
            peers[i].SendText(json);
        }
    }

    private static void NotifyStreamState()
    {
        WsPeer[] peers;
        bool active;
        int rate;
        int channels;
        string channel;

        lock (broadcastLock)
        {
            peers = broadcastListeners.ToArray();
            active = broadcaster != null;
            rate = broadcastRate;
            channels = broadcastChannels;
            channel = selectedChannel;
        }

        string json = active
            ? "{\"type\":\"stream\",\"format\":\"pcm-s16le\",\"sampleRate\":" + rate +
                ",\"channels\":" + channels + ",\"channel\":\"" + JsonEscape(channel) + "\"}"
            : "{\"type\":\"idle\",\"channel\":\"" + JsonEscape(channel) + "\"}";

        for (int i = 0; i < peers.Length; i++)
        {
            peers[i].SendText(json);
        }
    }

    private static bool IsLocalOrPrivate(IPAddress address)
    {
        if (IPAddress.IsLoopback(address)) return true;
        if (address.AddressFamily != AddressFamily.InterNetwork) return false;

        byte[] bytes = address.GetAddressBytes();

        if (bytes[0] == 10) return true;
        if (bytes[0] == 192 && bytes[1] == 168) return true;
        if (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) return true;

        return false;
    }

    private static int ParseInt(Dictionary<string, string> query, string name, int fallback)
    {
        string value;

        if (!query.TryGetValue(name, out value)) return fallback;

        int parsed;
        return int.TryParse(value, out parsed) ? parsed : fallback;
    }

    private static bool ReadClientFrame(Stream stream, out int opcode, out byte[] payload)
    {
        opcode = 0;
        payload = new byte[0];

        byte[] header = new byte[2];
        if (!ReadExact(stream, header, 0, 2)) return false;

        bool masked = (header[1] & 0x80) != 0;
        opcode = header[0] & 0x0f;

        long length = header[1] & 0x7f;

        if (length == 126)
        {
            byte[] ext = new byte[2];
            if (!ReadExact(stream, ext, 0, 2)) return false;
            length = (ext[0] << 8) | ext[1];
        }
        else if (length == 127)
        {
            byte[] ext = new byte[8];
            if (!ReadExact(stream, ext, 0, 8)) return false;

            length = 0;
            for (int i = 0; i < 8; i++)
            {
                length = (length << 8) | ext[i];
            }
        }

        if (length < 0 || length > MaxMessageSize) return false;

        byte[] mask = new byte[4];
        if (masked && !ReadExact(stream, mask, 0, 4)) return false;

        payload = new byte[(int)length];
        if (length > 0 && !ReadExact(stream, payload, 0, payload.Length)) return false;

        if (masked)
        {
            for (int i = 0; i < payload.Length; i++)
            {
                payload[i] = (byte)(payload[i] ^ mask[i % 4]);
            }
        }

        return true;
    }

    private sealed class WsPeer
    {
        private readonly Stream stream;
        private readonly object writeLock = new object();
        private volatile bool closed;

        public readonly TcpClient Client;
        public readonly string Kind;

        public WsPeer(TcpClient client, Stream stream, string kind)
        {
            this.Client = client;
            this.stream = stream;
            this.Kind = kind;
        }

        public bool Closed
        {
            get { return closed; }
        }

        public bool SendText(string text)
        {
            byte[] data = Encoding.UTF8.GetBytes(text);
            return SendFrame(0x1, data, data.Length);
        }

        public bool SendBinary(byte[] data, int count)
        {
            return SendFrame(0x2, data, count);
        }

        public bool SendClose(int code)
        {
            byte[] payload = new byte[2];
            payload[0] = (byte)((code >> 8) & 0xff);
            payload[1] = (byte)(code & 0xff);
            return SendFrame(0x8, payload, payload.Length);
        }

        public bool SendFrame(int opcode, byte[] payload, int count)
        {
            if (closed) return false;

            byte[] header;

            if (count < 126)
            {
                header = new byte[2];
                header[0] = (byte)(0x80 | opcode);
                header[1] = (byte)count;
            }
            else if (count < 65536)
            {
                header = new byte[4];
                header[0] = (byte)(0x80 | opcode);
                header[1] = 126;
                header[2] = (byte)((count >> 8) & 0xff);
                header[3] = (byte)(count & 0xff);
            }
            else
            {
                header = new byte[10];
                header[0] = (byte)(0x80 | opcode);
                header[1] = 127;
                long length = count;

                for (int i = 0; i < 8; i++)
                {
                    header[9 - i] = (byte)(length & 0xff);
                    length >>= 8;
                }
            }

            lock (writeLock)
            {
                try
                {
                    stream.Write(header, 0, header.Length);
                    if (count > 0) stream.Write(payload, 0, count);
                    stream.Flush();
                    return true;
                }
                catch (Exception)
                {
                    closed = true;
                    return false;
                }
            }
        }

        public void Close()
        {
            closed = true;

            try { Client.Close(); } catch (Exception) { }
        }
    }

    private sealed class PrefixStream : Stream
    {
        private readonly byte[] prefix;
        private int position;
        private readonly Stream inner;

        public PrefixStream(byte[] prefix, Stream inner)
        {
            this.prefix = prefix ?? new byte[0];
            this.inner = inner;
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return true; } }
        public override long Length { get { throw new NotSupportedException(); } }

        public override long Position
        {
            get { throw new NotSupportedException(); }
            set { throw new NotSupportedException(); }
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (position < prefix.Length)
            {
                int available = Math.Min(count, prefix.Length - position);
                Array.Copy(prefix, position, buffer, offset, available);
                position += available;
                return available;
            }

            return inner.Read(buffer, offset, count);
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            inner.Write(buffer, offset, count);
        }

        public override void Flush() { inner.Flush(); }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }
    }

    private sealed class Proxy
    {
        private readonly Stream wsIn;
        private readonly Stream wsOut;
        private readonly SslStream tls;
        private readonly TcpClient mumbleClient;
        private readonly TcpClient browserClient;
        private readonly object writeLock = new object();
        private readonly object closeLock = new object();
        private volatile bool closed;

        public Proxy(Stream wsIn, Stream wsOut, SslStream tls, TcpClient mumbleClient, TcpClient browserClient)
        {
            this.wsIn = wsIn;
            this.wsOut = wsOut;
            this.tls = tls;
            this.mumbleClient = mumbleClient;
            this.browserClient = browserClient;
        }

        public void PumpClientToMumble()
        {
            MemoryStream fragmented = null;
            int fragmentedOpcode = 0;
            byte[] header = new byte[2];

            try
            {
                while (!closed)
                {
                    if (!ReadExact(wsIn, header, 0, 2)) break;

                    bool fin = (header[0] & 0x80) != 0;
                    int opcode = header[0] & 0x0f;
                    bool masked = (header[1] & 0x80) != 0;

                    long length = header[1] & 0x7f;

                    if (length == 126)
                    {
                        byte[] ext = new byte[2];
                        if (!ReadExact(wsIn, ext, 0, 2)) break;
                        length = (ext[0] << 8) | ext[1];
                    }
                    else if (length == 127)
                    {
                        byte[] ext = new byte[8];
                        if (!ReadExact(wsIn, ext, 0, 8)) break;

                        length = 0;
                        for (int i = 0; i < 8; i++)
                        {
                            length = (length << 8) | ext[i];
                        }
                    }

                    if (length < 0 || length > MaxMessageSize) break;
                    if (!masked) break;

                    byte[] mask = new byte[4];
                    if (!ReadExact(wsIn, mask, 0, 4)) break;

                    byte[] payload = new byte[(int)length];
                    if (length > 0 && !ReadExact(wsIn, payload, 0, payload.Length)) break;

                    for (int i = 0; i < payload.Length; i++)
                    {
                        payload[i] = (byte)(payload[i] ^ mask[i % 4]);
                    }

                    if (opcode == 0x8)
                    {
                        SendClose(1000, "bye");
                        break;
                    }

                    if (opcode == 0x9)
                    {
                        WriteFrame(0xA, payload);
                        continue;
                    }

                    if (opcode == 0xA)
                    {
                        continue;
                    }

                    if (opcode == 0x1)
                    {
                        // Текстовые кадры Mumble не использует — игнорируем.
                        continue;
                    }

                    if (opcode == 0x0)
                    {
                        if (fragmented == null) break;

                        fragmented.Write(payload, 0, payload.Length);
                        if (fragmented.Length > MaxMessageSize) break;

                        if (fin)
                        {
                            byte[] message = fragmented.ToArray();
                            fragmented = null;

                            if (fragmentedOpcode == 0x2)
                            {
                                WriteTls(message);
                            }

                            fragmentedOpcode = 0;
                        }

                        continue;
                    }

                    if (opcode == 0x2)
                    {
                        if (!fin)
                        {
                            fragmented = new MemoryStream();
                            fragmented.Write(payload, 0, payload.Length);
                            fragmentedOpcode = opcode;
                            continue;
                        }

                        WriteTls(payload);
                    }
                }
            }
            catch (Exception error)
            {
                if (!closed) Log("client pump: " + error.Message);
            }

            Close();
        }

        public void PumpMumbleToClient()
        {
            byte[] buffer = new byte[64 * 1024];

            try
            {
                while (!closed)
                {
                    int read = tls.Read(buffer, 0, buffer.Length);
                    if (read <= 0) break;

                    WriteFrame(0x2, buffer, read);
                }
            }
            catch (Exception error)
            {
                if (!closed) Log("mumble pump: " + error.Message);
            }

            Close();
        }

        public void Close()
        {
            lock (closeLock)
            {
                if (closed) return;
                closed = true;
            }

            try { tls.Close(); } catch (Exception) { }
            try { mumbleClient.Close(); } catch (Exception) { }
            try { browserClient.Close(); } catch (Exception) { }
        }

        private void WriteTls(byte[] payload)
        {
            if (closed) return;

            try
            {
                tls.Write(payload, 0, payload.Length);
                tls.Flush();
            }
            catch (Exception)
            {
                Close();
            }
        }

        private void SendClose(int code, string reason)
        {
            byte[] text = Encoding.UTF8.GetBytes(reason ?? string.Empty);
            byte[] payload = new byte[2 + text.Length];
            payload[0] = (byte)((code >> 8) & 0xff);
            payload[1] = (byte)(code & 0xff);
            Array.Copy(text, 0, payload, 2, text.Length);
            WriteFrame(0x8, payload);
        }

        private void WriteFrame(int opcode, byte[] payload)
        {
            WriteFrame(opcode, payload, payload.Length);
        }

        private void WriteFrame(int opcode, byte[] payload, int count)
        {
            if (closed) return;

            byte[] header;

            if (count < 126)
            {
                header = new byte[2];
                header[0] = (byte)(0x80 | opcode);
                header[1] = (byte)count;
            }
            else if (count < 65536)
            {
                header = new byte[4];
                header[0] = (byte)(0x80 | opcode);
                header[1] = 126;
                header[2] = (byte)((count >> 8) & 0xff);
                header[3] = (byte)(count & 0xff);
            }
            else
            {
                header = new byte[10];
                header[0] = (byte)(0x80 | opcode);
                header[1] = 127;
                long length = count;

                for (int i = 0; i < 8; i++)
                {
                    header[9 - i] = (byte)(length & 0xff);
                    length >>= 8;
                }
            }

            lock (writeLock)
            {
                try
                {
                    wsOut.Write(header, 0, header.Length);
                    if (count > 0) wsOut.Write(payload, 0, count);
                    wsOut.Flush();
                }
                catch (Exception)
                {
                    closed = true;
                }
            }
        }
    }

    private static bool ReadExact(Stream stream, byte[] buffer, int offset, int count)
    {
        while (count > 0)
        {
            int read;

            try
            {
                read = stream.Read(buffer, offset, count);
            }
            catch (Exception)
            {
                return false;
            }

            if (read <= 0) return false;

            offset += read;
            count -= read;
        }

        return true;
    }
}
