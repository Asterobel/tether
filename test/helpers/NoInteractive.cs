// Test helper: runs a command line under the current user's token with NT AUTHORITY\INTERACTIVE (S-1-5-4) switched to
// deny-only, which is what a non-interactive owner session looks like as far as that SID goes. Needs no privilege.
// Usage: NoInteractive.exe <command line...>   (exit code = the child's exit code)
using System;
using System.Runtime.InteropServices;
using System.Text;

internal static class NoInteractive
{
    [StructLayout(LayoutKind.Sequential)] private struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool CreateRestrictedToken(IntPtr existing, uint flags, uint nDisable, SID_AND_ATTRIBUTES[] disable, uint nDelete, IntPtr del, uint nRestrict, IntPtr restrict, out IntPtr newToken);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool ConvertStringSidToSid(string s, out IntPtr sid);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessAsUser(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr h, out uint code);

    private static int Main(string[] args)
    {
        if (args.Length == 0) return 2;
        IntPtr token, restricted, sid;
        if (!OpenProcessToken(GetCurrentProcess(), 0x2 | 0x8 | 0x1, out token)) return Err("OpenProcessToken");
        if (!ConvertStringSidToSid("S-1-5-4", out sid)) return Err("ConvertStringSidToSid");
        SID_AND_ATTRIBUTES[] disable = new SID_AND_ATTRIBUTES[] { new SID_AND_ATTRIBUTES { Sid = sid, Attributes = 0 } };
        if (!CreateRestrictedToken(token, 0, 1, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted)) return Err("CreateRestrictedToken");
        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = 0x100;
        si.hStdInput = GetStdHandle(-10); si.hStdOutput = GetStdHandle(-11); si.hStdError = GetStdHandle(-12);
        foreach (IntPtr h in new IntPtr[] { si.hStdInput, si.hStdOutput, si.hStdError }) SetHandleInformation(h, 1, 1);
        PROCESS_INFORMATION pi;
        StringBuilder cmd = new StringBuilder(string.Join(" ", args));
        if (!CreateProcessAsUser(restricted, null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref si, out pi)) return Err("CreateProcessAsUser");
        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
        uint code;
        GetExitCodeProcess(pi.hProcess, out code);
        return (int)code;
    }

    private static int Err(string what) { Console.Error.WriteLine(what + " failed: " + Marshal.GetLastWin32Error()); return 125; }
}
