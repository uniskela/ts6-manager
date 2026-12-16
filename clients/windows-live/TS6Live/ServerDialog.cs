using System;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace TS6Live;

internal sealed class ServerDialog : Window
{
    private sealed record SavedServer(string Address, int Port);

    private static readonly string SettingsPath = Path.Combine(
        Environment.GetFolderPath(
            Environment.SpecialFolder.LocalApplicationData),
        "TS6ManagerLive",
        "server.json");

    private readonly TextBox address = new();
    private readonly TextBox port = new() { Text = "1936" };
    private readonly CheckBox remember = new()
    {
        Content = "Servereinstellungen speichern",
        IsChecked = true
    };

    internal ServerDialog()
    {
        Title = "TS6 Manager Live - Server";
        Width = 480;
        SizeToContent = SizeToContent.Height;
        ResizeMode = ResizeMode.NoResize;
        WindowStartupLocation =
            WindowStartupLocation.CenterScreen;

        Background = new SolidColorBrush(
            Color.FromRgb(20, 25, 34));

        Foreground = Brushes.White;
        FontSize = 14;

        var panel = new StackPanel
        {
            Margin = new Thickness(24)
        };

        Content = panel;

        panel.Children.Add(new TextBlock
        {
            Text = "TS6 MANAGER LIVE",
            FontSize = 26,
            FontWeight = FontWeights.Bold,
            Margin = new Thickness(0, 0, 0, 12)
        });

        panel.Children.Add(new TextBlock
        {
            Text = "HTTPS-Serveradresse",
            Margin = new Thickness(0, 8, 0, 5)
        });

        address.Padding = new Thickness(8);
        panel.Children.Add(address);

        panel.Children.Add(new TextBlock
        {
            Text = "RTMPS-Port",
            Margin = new Thickness(0, 14, 0, 5)
        });

        port.Padding = new Thickness(8);
        panel.Children.Add(port);

        remember.Foreground = Brushes.White;
        remember.Margin = new Thickness(0, 16, 0, 16);
        panel.Children.Add(remember);

        var connect = new Button
        {
            Content = "Verbinden",
            Padding = new Thickness(12),
            IsDefault = true,
            Background = new SolidColorBrush(
                Color.FromRgb(182, 233, 204))
        };

        connect.Click += (_, _) => Connect();
        panel.Children.Add(connect);

        var cancel = new Button
        {
            Content = "Abbrechen",
            Padding = new Thickness(8),
            Margin = new Thickness(0, 8, 0, 0),
            IsCancel = true
        };

        panel.Children.Add(cancel);

        panel.Children.Add(new TextBlock
        {
            Text = "HTTPS / RTMPS - Zertifikatspruefung aktiv",
            Foreground = Brushes.LightGray,
            FontSize = 12,
            Margin = new Thickness(0, 16, 0, 0)
        });

        LoadSavedServer();
    }

    private void LoadSavedServer()
    {
        try
        {
            if (File.Exists(SettingsPath))
            {
                var saved = JsonSerializer.Deserialize<SavedServer>(
                    File.ReadAllText(SettingsPath));

                if (saved != null)
                {
                    address.Text = saved.Address;
                    port.Text = saved.Port.ToString();
                }
            }
        }
        catch
        {
            // Invalid settings must not prevent startup.
        }

        address.Text =
            Environment.GetEnvironmentVariable(
                "TS6_LIVE_SERVER_URL") ?? address.Text;

        port.Text =
            Environment.GetEnvironmentVariable(
                "TS6_LIVE_RTMPS_PORT") ?? port.Text;
    }

    private void Connect()
    {
        try
        {
            if (!Uri.TryCreate(address.Text.Trim(),
                UriKind.Absolute, out var uri)
                || uri.Scheme != Uri.UriSchemeHttps
                || string.IsNullOrEmpty(uri.Host)
                || !string.IsNullOrEmpty(uri.UserInfo)
                || !string.IsNullOrEmpty(uri.Query)
                || !string.IsNullOrEmpty(uri.Fragment)
                || uri.AbsolutePath != "/")
            {
                throw new InvalidOperationException(
                    "Bitte eine gueltige HTTPS-Serveradresse eingeben.");
            }

            if (!int.TryParse(port.Text.Trim(), out int value)
                || value < 1 || value > 65535)
            {
                throw new InvalidOperationException(
                    "Ungueltiger RTMPS-Port.");
            }

            string origin = uri.GetLeftPart(UriPartial.Authority);

            if (remember.IsChecked == true)
            {
                Directory.CreateDirectory(
                    Path.GetDirectoryName(SettingsPath)!);

                string temp = SettingsPath + "." +
                    Guid.NewGuid().ToString("N") + ".tmp";

                try
                {
                    File.WriteAllText(temp,
                        JsonSerializer.Serialize(
                            new SavedServer(origin, value)));

                    File.Move(temp, SettingsPath, true);
                }
                finally
                {
                    if (File.Exists(temp))
                        File.Delete(temp);
                }
            }
            else if (File.Exists(SettingsPath))
            {
                File.Delete(SettingsPath);
            }

            Environment.SetEnvironmentVariable(
                "TS6_LIVE_SERVER_URL",
                origin,
                EnvironmentVariableTarget.Process);

            Environment.SetEnvironmentVariable(
                "TS6_LIVE_RTMPS_PORT",
                value.ToString(),
                EnvironmentVariableTarget.Process);

            DialogResult = true;
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, ex.Message,
                "TS6 Manager Live",
                MessageBoxButton.OK,
                MessageBoxImage.Warning);
        }
    }
}
