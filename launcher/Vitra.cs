// Vitra.exe: opens the Vitra page (hosted on Cloudflare) in the default browser.
using System.Diagnostics;
[assembly: System.Reflection.AssemblyTitle("Vitra")]
[assembly: System.Reflection.AssemblyProduct("Vitra")]
class Vitra {
  static void Main() {
    Process.Start(new ProcessStartInfo("https://vitra.explorerkillsword0.workers.dev/host") { UseShellExecute = true });
  }
}
