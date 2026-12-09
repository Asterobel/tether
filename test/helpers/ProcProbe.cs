// Test helper: tries to open another process (and its threads) with the requested access, the way a sandboxed command
// could try to read tether's memory. Prints "proc=OK|ERR<code>" and "threads=<opened>/<total>".
// Usage: ProcProbe.exe <pid> <hex process access> <hex thread access>
using System;
using System.Runtime.InteropServices;

internal static class ProcProbe
{
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenThread(uint access, bool inherit, uint tid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool Thread32First(IntPtr snap, ref THREADENTRY32 te);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool Thread32Next(IntPtr snap, ref THREADENTRY32 te);

    [StructLayout(LayoutKind.Sequential)]
    private struct THREADENTRY32 { public uint dwSize, cntUsage, th32ThreadID, th32OwnerProcessID; public int tpBasePri, tpDeltaPri; public uint dwFlags; }

    private static int Main(string[] args)
    {
        uint pid = uint.Parse(args[0]);
        uint pAccess = Convert.ToUInt32(args[1], 16);
        uint tAccess = Convert.ToUInt32(args[2], 16);
        IntPtr h = OpenProcess(pAccess, false, pid);
        if (h == IntPtr.Zero) Console.WriteLine("proc=ERR" + Marshal.GetLastWin32Error());
        else { Console.WriteLine("proc=OK"); CloseHandle(h); }

        IntPtr snap = CreateToolhelp32Snapshot(0x4, 0);
        int total = 0, opened = 0;
        THREADENTRY32 te = new THREADENTRY32();
        te.dwSize = (uint)Marshal.SizeOf(typeof(THREADENTRY32));
        if (snap != IntPtr.Zero && snap != new IntPtr(-1) && Thread32First(snap, ref te))
        {
            do
            {
                if (te.th32OwnerProcessID != pid) continue;
                total++;
                IntPtr t = OpenThread(tAccess, false, te.th32ThreadID);
                if (t != IntPtr.Zero) { opened++; CloseHandle(t); }
            } while (Thread32Next(snap, ref te));
        }
        Console.WriteLine("threads=" + opened + "/" + total);
        return 0;
    }
}
