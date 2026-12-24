using System;
using System.IO;
using System.IO.Compression;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;

internal static class Program
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(
        IntPtr hwnd, string text, string caption, uint type);

    [STAThread]
    private static int Main(string[] args)
    {
        string directory = Path.Combine(
            Path.GetTempPath(),
            "TS6Live",
            Guid.NewGuid().ToString("N"));

        try
        {
            Directory.CreateDirectory(directory);

            using (var payload = Assembly.GetExecutingAssembly()
                .GetManifestResourceStream("TS6Live.Payload.zip")
                ?? throw new Exception("Embedded payload missing."))
            {
                using var archive = new ZipArchive(
                    payload, ZipArchiveMode.Read);

                archive.ExtractToDirectory(directory);
            }

            var info = new ProcessStartInfo
            {
                FileName = Path.Combine(directory, "TS6Live.exe"),
                WorkingDirectory = directory,
                UseShellExecute = false
            };

            foreach (string arg in args)
                info.ArgumentList.Add(arg);

            using var process = Process.Start(info)
                ?? throw new Exception("TS6Live could not start.");

            process.WaitForExit();
            return process.ExitCode;
        }
        catch (Exception ex)
        {
            MessageBoxW(IntPtr.Zero, ex.Message, "TS6Live", 16);
            return 1;
        }
        finally
        {
            try
            {
                if (Directory.Exists(directory))
                    Directory.Delete(directory, true);
            }
            catch { }
        }
    }
}
