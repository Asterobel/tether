// tether-sandbox: starts one program in a write-restricted Windows sandbox.
//
// The design is ported from the "unelevated" Windows sandbox of OpenAI Codex (Apache-2.0,
// https://github.com/openai/codex, codex-rs/windows-sandbox-rs, commit dba4920b862478979ea97a4cc77b9e0a4fd8b0af):
// a restricted token (DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED) at normal Medium integrity whose
// restricting SIDs are [capability SID, logon SID, Everyone], with NT AUTHORITY\INTERACTIVE (S-1-5-4) disabled,
// a private default DACL, CreateProcessAsUserW on a private desktop, and a job object that kills the whole tree.
// Writes succeed only where the capability SID has been granted access. Tether's own state folder (~/.tether) is
// protected from sandboxed reads via a Protected DACL with a capability-SID deny ACE plus an S-1-5-4 Conditional
// Allow ACE (XA), so project folders never need Mandatory Integrity Labels (WRITE_OWNER).
// This is a C# / P-Invoke rewrite, not a copy of the Rust code. See NOTICE.
//
// Usage:
//   tether-sandbox run       --cap <SID> --cwd <dir> [--app <exe>] [--verbatim <commandline>] -- <program> <args...>
//   tether-sandbox --cap <SID> --cwd <dir> -- <program> <args...>              (same as run)
//   tether-sandbox grant     --cap <SID> --path <dir>                          modify rights for the SID, inherited by children
//   tether-sandbox grant-tmp --cap <SID> --path <dir>                          protected DACL for sandbox-tmp inside ~/.tether
//   tether-sandbox deny      --cap <SID> --path <path>                         deny write/delete to the SID (directories inherit)
//   tether-sandbox deny-read --cap <SID[,SID...]> --path <path>                protected DACL with cap-SID deny + S-1-5-4 XA allow
//   tether-sandbox unprotect --path <path>                                     restore normal inherited DACL on ~/.tether
//   tether-sandbox protect-process --pid <pid>                                 owner-only (INTERACTIVE) DACL on a process object
//   tether-sandbox revoke    --cap <SID> --path <dir>                        remove every ACE of the SID from the path
//   tether-sandbox quote -- <args...>                                          print the command line the arguments would get
// Plain C# 5 so the .NET Framework 4 compiler that ships with Windows can build it.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

internal static class TetherSandbox
{
    private const int LauncherError = 125;

    // ---- constants ----
    private const uint DISABLE_MAX_PRIVILEGE = 0x1, LUA_TOKEN = 0x4, WRITE_RESTRICTED = 0x8;
    private const uint TOKEN_ASSIGN_PRIMARY = 0x1, TOKEN_DUPLICATE = 0x2, TOKEN_QUERY = 0x8, TOKEN_ADJUST_PRIVILEGES = 0x20,
        TOKEN_ADJUST_DEFAULT = 0x80, TOKEN_ADJUST_SESSIONID = 0x100;
    private const int TokenUser = 1, TokenGroups = 2, TokenDefaultDacl = 6;
    private const uint SE_GROUP_ENABLED = 0x00000004, SE_GROUP_LOGON_ID = 0xC0000000;
    private const int WinWorldSid = 1;
    private const string InteractiveSid = "S-1-5-4";
    // The logon-type SIDs a token carries depending on how its session started: INTERACTIVE (console, RDP), BATCH
    // (scheduled task), SERVICE, NETWORK (SSH and other network logons), REMOTE INTERACTIVE. The owner's own token holds
    // one of them enabled; the sandbox token gets every one it has switched to deny-only, so an ACE that needs any of
    // them in Member_of_Any is true for the owner and false for a sandboxed command, in every kind of session.
    private static readonly string[] BaseLogonTypeSids = new string[] { "S-1-5-4", "S-1-5-3", "S-1-5-6", "S-1-5-2", "S-1-5-14" };
    // Test hook: one more SID treated as a logon-type SID (a stand-in for BATCH/SERVICE/NETWORK in tests that cannot get such a token).
    // Sound by symmetry: whatever is in this list is both accepted by the ACE condition and switched to deny-only in the sandbox token.
    private static string[] LogonTypeSids
    {
        get
        {
            string extra = Environment.GetEnvironmentVariable("TETHER_SANDBOX_EXTRA_LOGON_SID");
            if (string.IsNullOrEmpty(extra) || !Regex.IsMatch(extra, @"^S-1-\d+(-\d+)+$")) return BaseLogonTypeSids;
            List<string> all = new List<string>(BaseLogonTypeSids); all.Add(extra); return all.ToArray();
        }
    }

    private static string LogonTypeCondition()
    {
        StringBuilder sb = new StringBuilder("(Member_of_Any {");
        for (int i = 0; i < LogonTypeSids.Length; i++) { if (i > 0) sb.Append(","); sb.Append("SID(").Append(LogonTypeSids[i]).Append(")"); }
        return sb.Append("})").ToString();
    }
    private const uint GENERIC_ALL = 0x10000000, READ_CONTROL = 0x20000;
    private const int GRANT_ACCESS = 1, SET_ACCESS = 2, DENY_ACCESS = 3, REVOKE_ACCESS = 4;
    private const uint OBJECT_INHERIT_ACE = 0x1, CONTAINER_INHERIT_ACE = 0x2;
    private const int SE_FILE_OBJECT = 1, SE_WINDOW_OBJECT = 7;
    private const uint DACL_SECURITY_INFORMATION = 0x00000004;
    private const uint PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
    private const uint UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
    // FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE
    private const uint ModifyMask = 0x120089 | 0x120116 | 0x1200A0 | 0x10000;
    // FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_DELETE_CHILD | FILE_WRITE_ATTRIBUTES | DELETE
    private const uint DenyWriteMask = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000;
    private const uint DESKTOP_ALL = 0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x20 | 0x40 | 0x80 | 0x100 | 0x10000 | READ_CONTROL | 0x40000 | 0x80000;
    private const uint CREATE_SUSPENDED = 0x4, CREATE_UNICODE_ENVIRONMENT = 0x400, CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x100;
    private const int STD_INPUT_HANDLE = -10, STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12;
    private const uint HANDLE_FLAG_INHERIT = 1;
    private const uint INFINITE = 0xFFFFFFFF;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    private const uint SE_PRIVILEGE_ENABLED = 2;

    // ---- structures ----
    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    private struct TRUSTEE
    {
        public IntPtr pMultipleTrustee; public int MultipleTrusteeOperation; public int TrusteeForm; public int TrusteeType; public IntPtr ptstrName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct EXPLICIT_ACCESS
    {
        public uint grfAccessPermissions; public int grfAccessMode; public uint grfInheritance; public TRUSTEE Trustee;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID { public uint LowPart; public int HighPart; }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_PRIVILEGES { public uint PrivilegeCount; public LUID Luid; public uint Attributes; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    // ---- imports ----
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr buf, int len, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(IntPtr token, int cls, IntPtr buf, int len);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CreateRestrictedToken(IntPtr existing, uint flags, uint disableCount, IntPtr disable, uint deleteCount, IntPtr delete,
        uint restrictCount, IntPtr restrict, out IntPtr newToken);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSidToSid(string s, out IntPtr sid);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr stringSid);
    [DllImport("advapi32.dll")]
    private static extern bool EqualSid(IntPtr sid1, IntPtr sid2);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint rev, out IntPtr sd, out uint size);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool defaulted);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CreateWellKnownSid(int type, IntPtr domain, IntPtr sid, ref int size);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool LookupPrivilegeValue(string system, string name, out LUID luid);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES state, int len, IntPtr prev, IntPtr retLen);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessAsUser(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("advapi32.dll")]
    private static extern int SetEntriesInAcl(int count, EXPLICIT_ACCESS[] entries, IntPtr oldAcl, out IntPtr newAcl);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetNamedSecurityInfo(string path, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int SetNamedSecurityInfo(string path, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
    [DllImport("advapi32.dll")]
    private static extern int SetSecurityInfo(IntPtr handle, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr p);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int len);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr devmode, int flags, uint access, IntPtr sa);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr desktop);

    private static Exception Fail(string what)
    {
        return new Exception(what + " failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message + " (" + Marshal.GetLastWin32Error() + ")");
    }

    private static Exception FailCode(string what, int code)
    {
        return new Exception(what + " failed: " + new Win32Exception(code).Message + " (" + code + ")");
    }

    // ---- entry ----
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0) { Console.Error.WriteLine("usage: tether-sandbox run|grant|grant-tmp|deny|deny-read|unprotect|revoke|quote ... (see the source header)"); return LauncherError; }
            string cmd = args[0];
            int rest = 1;
            if (cmd != "run" && cmd != "grant" && cmd != "grant-tmp" && cmd != "deny" && cmd != "deny-read" && cmd != "unprotect" && cmd != "protect-process" && cmd != "revoke" && cmd != "quote" && cmd != "version")
            {
                cmd = "run"; rest = 0;
            }
            switch (cmd)
            {
                case "version": Console.Out.WriteLine("tether-sandbox 3"); return 0;
                case "quote": return Quote(args, rest);
                case "protect-process": return ProtectProcess(args, rest);
                case "grant": case "grant-tmp": case "deny": case "deny-read": case "unprotect": case "revoke": return AclCommand(cmd, args, rest);
                default: return Run(args, rest);
            }
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("tether-sandbox: " + e.Message);
            return LauncherError;
        }
    }

    private static string Need(Dictionary<string, string> opts, string key)
    {
        string v;
        if (!opts.TryGetValue(key, out v) || v.Length == 0) throw new Exception("missing --" + key);
        return v;
    }

    /// Splits "--key value ..." options from the arguments after "--". Returns the options; `after` is the rest.
    private static Dictionary<string, string> ParseOptions(string[] args, int start, out List<string> after)
    {
        Dictionary<string, string> opts = new Dictionary<string, string>();
        after = new List<string>();
        int i = start;
        for (; i < args.Length; i++)
        {
            if (args[i] == "--") { i++; break; }
            if (!args[i].StartsWith("--") || i + 1 >= args.Length) throw new Exception("bad argument: " + args[i]);
            opts[args[i].Substring(2)] = args[i + 1];
            i++;
        }
        for (; i < args.Length; i++) after.Add(args[i]);
        return opts;
    }

    private static string CheckSid(string sid)
    {
        if (!Regex.IsMatch(sid, @"^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$")) throw new Exception("not a capability SID: " + sid);
        return sid;
    }

    private static IntPtr SidFromString(string s)
    {
        IntPtr sid;
        if (!ConvertStringSidToSid(s, out sid)) throw Fail("ConvertStringSidToSid(" + s + ")");
        return sid;
    }

    // ---- command-line quoting (CommandLineToArgvW compatible) ----
    internal static string QuoteArg(string a)
    {
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0) return a;
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < a.Length; i++)
        {
            char c = a[i];
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); }
            else { sb.Append('\\', backslashes); sb.Append(c); }
            backslashes = 0;
        }
        sb.Append('\\', backslashes * 2); // backslashes before the closing quote must be doubled
        sb.Append('"');
        return sb.ToString();
    }

    private static string JoinArgs(List<string> args)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Count; i++) { if (i > 0) sb.Append(' '); sb.Append(QuoteArg(args[i])); }
        return sb.ToString();
    }

    private static int Quote(string[] args, int start)
    {
        List<string> after;
        ParseOptions(args, start, out after);
        Console.Out.Write(JoinArgs(after));
        return 0;
    }

    // ---- token inspection helpers ----
    private static string CurrentUserSidString()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, out token)) throw Fail("OpenProcessToken");
        IntPtr buf = IntPtr.Zero, strPtr = IntPtr.Zero;
        try
        {
            int needed;
            GetTokenInformation(token, TokenUser, IntPtr.Zero, 0, out needed);
            if (needed <= 0) throw Fail("GetTokenInformation(TokenUser) size");
            buf = Marshal.AllocHGlobal(needed);
            if (!GetTokenInformation(token, TokenUser, buf, needed, out needed)) throw Fail("GetTokenInformation(TokenUser)");
            IntPtr userSid = Marshal.ReadIntPtr(buf, 0);
            if (!ConvertSidToStringSid(userSid, out strPtr)) throw Fail("ConvertSidToStringSid");
            return Marshal.PtrToStringUni(strPtr);
        }
        finally
        {
            if (strPtr != IntPtr.Zero) LocalFree(strPtr);
            if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
            CloseHandle(token);
        }
    }

    private static bool HasEnabledSid(IntPtr token, string targetSidStr)
    {
        IntPtr targetSid = SidFromString(targetSidStr);
        IntPtr groupsBuf = IntPtr.Zero;
        try
        {
            int needed;
            GetTokenInformation(token, TokenGroups, IntPtr.Zero, 0, out needed);
            if (needed <= 0) return false;
            groupsBuf = Marshal.AllocHGlobal(needed);
            if (!GetTokenInformation(token, TokenGroups, groupsBuf, needed, out needed)) return false;
            int count = Marshal.ReadInt32(groupsBuf);
            int stride = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
            for (int i = 0; i < count; i++)
            {
                int at = IntPtr.Size + i * stride;
                uint attrs = (uint)Marshal.ReadInt32(groupsBuf, at + IntPtr.Size);
                if ((attrs & SE_GROUP_ENABLED) == 0) continue;
                IntPtr sid = Marshal.ReadIntPtr(groupsBuf, at);
                if (EqualSid(sid, targetSid)) return true;
            }
            return false;
        }
        finally
        {
            if (groupsBuf != IntPtr.Zero) Marshal.FreeHGlobal(groupsBuf);
            LocalFree(targetSid);
        }
    }

    /// True when the current token carries at least one enabled logon-type SID, i.e. the owner can be told apart from a
    /// sandboxed child by the conditional ACEs. A token with none would lock the owner out, so callers refuse then.
    private static bool CurrentProcessHasInteractive()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, out token)) throw Fail("OpenProcessToken");
        try
        {
            foreach (string s in LogonTypeSids) if (HasEnabledSid(token, s)) return true;
            return false;
        }
        finally { CloseHandle(token); }
    }

    private static void ApplySddlDacl(string path, string sddl, uint secInfo)
    {
        IntPtr sd;
        uint sdSize;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sd, out sdSize))
            throw Fail("ConvertStringSecurityDescriptorToSecurityDescriptor(" + sddl + ")");
        try
        {
            bool present, defaulted;
            IntPtr dacl;
            if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out defaulted)) throw Fail("GetSecurityDescriptorDacl");
            if (!present) throw new Exception("SDDL did not produce a DACL");
            int code = SetNamedSecurityInfo(path, SE_FILE_OBJECT, secInfo, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
            if (code != 0) throw FailCode("SetNamedSecurityInfo(" + path + ")", code);
        }
        finally { LocalFree(sd); }
    }

    // ---- process protection ----
    // A write-restricted token does not restrict reads, so a sandboxed command running as the same user could
    // OpenProcess(PROCESS_VM_READ) on tether and scrape its memory (every token). protect-process replaces the target
    // process object's DACL (kernel object, SE_KERNEL_OBJECT = 6) with: SYSTEM full; the owner full only through a
    // Conditional ACE that needs INTERACTIVE (S-1-5-4) enabled (sandboxed tokens carry it deny-only); and an OWNER RIGHTS
    // ACE (S-1-3-4) holding only SYNCHRONIZE, which suppresses the implicit READ_CONTROL/WRITE_DAC owner rights.
    private const uint PROCESS_ALL = 0x1FFFFF, WRITE_DAC = 0x40000, SE_KERNEL_OBJECT = 6;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenThread(uint access, bool inherit, uint tid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Thread32First(IntPtr snap, ref THREADENTRY32 te);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Thread32Next(IntPtr snap, ref THREADENTRY32 te);

    [StructLayout(LayoutKind.Sequential)]
    private struct THREADENTRY32 { public uint dwSize, cntUsage, th32ThreadID, th32OwnerProcessID; public int tpBasePri, tpDeltaPri; public uint dwFlags; }

    private static void SetTokenDefaultDacl(uint pid, IntPtr dacl)
    {
        IntPtr proc = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (proc == IntPtr.Zero) throw Fail("OpenProcess(query " + pid + ")");
        try
        {
            IntPtr token;
            if (!OpenProcessToken(proc, TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, out token)) throw Fail("OpenProcessToken(" + pid + ")");
            try
            {
                IntPtr buf = Marshal.AllocHGlobal(IntPtr.Size);
                try
                {
                    Marshal.WriteIntPtr(buf, dacl); // TOKEN_DEFAULT_DACL { PACL DefaultDacl }
                    if (!SetTokenInformation(token, TokenDefaultDacl, buf, IntPtr.Size)) throw Fail("SetTokenInformation(TokenDefaultDacl)");
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(proc); }
    }

    private static void ProtectThreads(uint pid, IntPtr dacl)
    {
        IntPtr snap = CreateToolhelp32Snapshot(0x4, 0); // TH32CS_SNAPTHREAD
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) throw Fail("CreateToolhelp32Snapshot");
        try
        {
            THREADENTRY32 te = new THREADENTRY32();
            te.dwSize = (uint)Marshal.SizeOf(typeof(THREADENTRY32));
            if (!Thread32First(snap, ref te)) throw Fail("Thread32First");
            do
            {
                if (te.th32OwnerProcessID != pid) continue;
                IntPtr th = OpenThread(WRITE_DAC | READ_CONTROL, false, te.th32ThreadID);
                if (th == IntPtr.Zero) continue; // exited meanwhile
                try
                {
                    int code = SetSecurityInfo(th, (int)SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
                    if (code != 0) throw FailCode("SetSecurityInfo(thread " + te.th32ThreadID + ")", code);
                }
                finally { CloseHandle(th); }
            } while (Thread32Next(snap, ref te));
        }
        finally { CloseHandle(snap); }
    }

    private static int ProtectProcess(string[] args, int start)
    {
        List<string> after;
        Dictionary<string, string> opts = ParseOptions(args, start, out after);
        uint pid;
        if (!uint.TryParse(Need(opts, "pid"), out pid) || pid == 0) throw new Exception("bad --pid");
        // Same refusal as deny-read: without INTERACTIVE the owner would lock itself out of its own process.
        if (!CurrentProcessHasInteractive())
            throw new Exception("current session has no logon-type SID (INTERACTIVE, BATCH, SERVICE, NETWORK) enabled; refusing to protect the process");
        string userSid = CurrentUserSidString();
        string sddl = "D:P(A;;0x1fffff;;;SY)(XA;;0x1fffff;;;" + userSid + ";" + LogonTypeCondition() + ")(A;;0x100000;;;OW)";
        IntPtr proc = OpenProcess(WRITE_DAC | READ_CONTROL, false, pid);
        if (proc == IntPtr.Zero) throw Fail("OpenProcess(" + pid + ")");
        try
        {
            IntPtr sd;
            uint sdSize;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sd, out sdSize))
                throw Fail("ConvertStringSecurityDescriptorToSecurityDescriptor(" + sddl + ")");
            try
            {
                bool present, defaulted;
                IntPtr dacl;
                if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out defaulted) || !present) throw Fail("GetSecurityDescriptorDacl");
                int code = SetSecurityInfo(proc, (int)SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
                if (code != 0) throw FailCode("SetSecurityInfo(process " + pid + ")", code);
                // Threads (and child processes) are created with the creator token's default DACL. Make it the same
                // protected DACL so threads created later (libuv pool, workers) are born protected, then cover the
                // threads that already exist.
                SetTokenDefaultDacl(pid, dacl);
                ProtectThreads(pid, dacl);
            }
            finally { LocalFree(sd); }
        }
        finally { CloseHandle(proc); }
        return 0;
    }

    // ---- ACLs ----
    private static int AclCommand(string mode, string[] args, int start)
    {
        List<string> after;
        Dictionary<string, string> opts = ParseOptions(args, start, out after);
        string path = Path.GetFullPath(Need(opts, "path"));
        if (!File.Exists(path) && !Directory.Exists(path)) throw new Exception("no such path: " + path);
        bool isDir = Directory.Exists(path);

        if (mode == "deny-read")
        {
            // Guard against locking out a non-interactive session (service/SSH) where S-1-5-4 is absent.
            if (!CurrentProcessHasInteractive())
                throw new Exception("current session has no logon-type SID (INTERACTIVE, BATCH, SERVICE, NETWORK) enabled; refusing to apply deny-read");
            string rawCaps = Need(opts, "cap");
            string[] parts = rawCaps.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0) throw new Exception("missing --cap");
            string inh = isDir ? "OICI" : "";
            StringBuilder sb = new StringBuilder();
            sb.Append("D:P");
            for (int i = 0; i < parts.Length; i++)
            {
                string csid = CheckSid(parts[i].Trim());
                sb.Append("(D;").Append(inh).Append(";FA;;;").Append(csid).Append(")");
            }
            string userSid = CurrentUserSidString();
            // Normal interactive owner processes have S-1-5-4 enabled and pass the XA condition;
            // sandboxed children have S-1-5-4 disabled (SE_GROUP_USE_FOR_DENY_ONLY) and are denied by the kernel.
            sb.Append("(XA;").Append(inh).Append(";FA;;;").Append(userSid).Append(";").Append(LogonTypeCondition()).Append(")");
            sb.Append("(A;").Append(inh).Append(";FA;;;SY)");
            sb.Append("(A;").Append(inh).Append(";FA;;;BA)");
            ApplySddlDacl(path, sb.ToString(), DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION);
            return 0;
        }

        if (mode == "unprotect")
        {
            string inh = isDir ? "OICI" : "";
            string userSid = CurrentUserSidString();
            string sddl = "D:AI(A;" + inh + ";FA;;;" + userSid + ")(A;" + inh + ";FA;;;SY)(A;" + inh + ";FA;;;BA)";
            ApplySddlDacl(path, sddl, DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION);
            return 0;
        }

        if (mode == "grant-tmp")
        {
            string csid = CheckSid(Need(opts, "cap"));
            string userSid = CurrentUserSidString();
            string inh = isDir ? "OICI" : "";
            // Protected DACL on sandbox-tmp/<id> breaks inheritance from ~/.tether's XA/deny-read DACL, giving
            // unconditional owner + capability-SID write access only inside this project's private temp folder.
            string sddl = "D:P(A;" + inh + ";FA;;;" + userSid + ")(A;" + inh + ";0x1301bf;;;" + csid + ")(A;" + inh + ";FA;;;SY)(A;" + inh + ";FA;;;BA)";
            ApplySddlDacl(path, sddl, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION);
            return 0;
        }

        string sidText = CheckSid(Need(opts, "cap"));
        IntPtr sid = SidFromString(sidText);
        try
        {
            IntPtr owner, group, dacl, sacl, sd;
            int code = GetNamedSecurityInfo(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, out owner, out group, out dacl, out sacl, out sd);
            if (code != 0) throw FailCode("GetNamedSecurityInfo", code);
            try
            {
                EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
                ea.Trustee.ptstrName = sid; // TRUSTEE_IS_SID is 0
                uint inherit = isDir ? (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) : 0;
                if (mode == "grant") { ea.grfAccessPermissions = ModifyMask; ea.grfAccessMode = SET_ACCESS; ea.grfInheritance = inherit; }
                else if (mode == "deny") { ea.grfAccessPermissions = DenyWriteMask; ea.grfAccessMode = DENY_ACCESS; ea.grfInheritance = inherit; }
                else { ea.grfAccessPermissions = 0; ea.grfAccessMode = REVOKE_ACCESS; ea.grfInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE; }
                if (mode == "revoke" && dacl == IntPtr.Zero) return 0; // a null DACL has nothing to revoke
                IntPtr newDacl;
                code = SetEntriesInAcl(1, new EXPLICIT_ACCESS[] { ea }, dacl, out newDacl);
                if (code != 0) throw FailCode("SetEntriesInAcl", code);
                try
                {
                    // REVOKE_ACCESS only removes ACEs: an unchanged ACL must not be written (it would re-propagate inheritance).
                    if (mode == "revoke" && dacl != IntPtr.Zero && Marshal.ReadInt16(newDacl, 4) == Marshal.ReadInt16(dacl, 4)) return 0;
                    code = SetNamedSecurityInfo(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, newDacl, IntPtr.Zero);
                    if (code != 0) throw FailCode("SetNamedSecurityInfo(" + path + ")", code);
                }
                finally { LocalFree(newDacl); }
            }
            finally { if (sd != IntPtr.Zero) LocalFree(sd); }
        }
        finally { LocalFree(sid); }
        return 0;
    }

    // ---- token ----
    private static byte[] LogonSid(IntPtr token, out IntPtr groupsBuf)
    {
        int needed;
        GetTokenInformation(token, TokenGroups, IntPtr.Zero, 0, out needed);
        if (needed <= 0) throw Fail("GetTokenInformation(TokenGroups) size");
        groupsBuf = Marshal.AllocHGlobal(needed);
        if (!GetTokenInformation(token, TokenGroups, groupsBuf, needed, out needed)) throw Fail("GetTokenInformation(TokenGroups)");
        int count = Marshal.ReadInt32(groupsBuf);
        int stride = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
        for (int i = 0; i < count; i++)
        {
            int at = IntPtr.Size + i * stride;
            uint attrs = (uint)Marshal.ReadInt32(groupsBuf, at + IntPtr.Size);
            if ((attrs & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID)
            {
                IntPtr p = Marshal.ReadIntPtr(groupsBuf, at);
                int len = 8 + Marshal.ReadByte(p, 1) * 4;
                byte[] sid = new byte[len];
                Marshal.Copy(p, sid, 0, len);
                return sid;
            }
        }
        throw new Exception("the current token has no logon SID");
    }

    private static IntPtr Pin(byte[] bytes)
    {
        IntPtr p = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, p, bytes.Length);
        return p;
    }

    private static void SetDefaultDacl(IntPtr token, IntPtr logonSid)
    {
        // Keep child-process and IPC access within this logon session. OWNER RIGHTS (S-1-3-4) limited to READ_CONTROL
        // suppresses the owner's implicit WRITE_DAC, so another logon of the same account cannot rewrite the DACL.
        IntPtr ownerRights = SidFromString("S-1-3-4");
        try
        {
            EXPLICIT_ACCESS[] ea = new EXPLICIT_ACCESS[2];
            ea[0].grfAccessPermissions = GENERIC_ALL; ea[0].grfAccessMode = GRANT_ACCESS; ea[0].Trustee.ptstrName = logonSid;
            ea[1].grfAccessPermissions = READ_CONTROL; ea[1].grfAccessMode = GRANT_ACCESS; ea[1].Trustee.ptstrName = ownerRights;
            IntPtr acl;
            int code = SetEntriesInAcl(2, ea, IntPtr.Zero, out acl);
            if (code != 0) throw FailCode("SetEntriesInAcl(default DACL)", code);
            IntPtr info = Marshal.AllocHGlobal(IntPtr.Size);
            try
            {
                Marshal.WriteIntPtr(info, acl);
                if (!SetTokenInformation(token, TokenDefaultDacl, info, IntPtr.Size)) throw Fail("SetTokenInformation(TokenDefaultDacl)");
            }
            finally { Marshal.FreeHGlobal(info); LocalFree(acl); }
        }
        finally { LocalFree(ownerRights); }
    }

    private static void EnablePrivilege(IntPtr token, string name)
    {
        LUID luid;
        if (!LookupPrivilegeValue(null, name, out luid)) throw Fail("LookupPrivilegeValue");
        TOKEN_PRIVILEGES tp = new TOKEN_PRIVILEGES();
        tp.PrivilegeCount = 1; tp.Luid = luid; tp.Attributes = SE_PRIVILEGE_ENABLED;
        if (!AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero)) throw Fail("AdjustTokenPrivileges");
        if (Marshal.GetLastWin32Error() != 0) throw FailCode("AdjustTokenPrivileges", Marshal.GetLastWin32Error());
    }

    /// Restricted token: restricting SIDs are [capability, logon, Everyone] at normal Medium integrity,
    /// with every logon-type SID (INTERACTIVE, BATCH, SERVICE, NETWORK, REMOTE INTERACTIVE) deny-only so the conditional
    /// ACEs on ~/.tether and on tether's own process evaluate FALSE for it.
    private static IntPtr MakeRestrictedToken(string capSid)
    {
        IntPtr baseToken;
        uint want = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID | TOKEN_ADJUST_PRIVILEGES;
        if (!OpenProcessToken(GetCurrentProcess(), want, out baseToken)) throw Fail("OpenProcessToken");
        IntPtr groups = IntPtr.Zero, cap = IntPtr.Zero, logon = IntPtr.Zero, everyone = IntPtr.Zero, list = IntPtr.Zero;
        IntPtr disableList = IntPtr.Zero;
        List<IntPtr> disabledSids = new List<IntPtr>();
        try
        {
            cap = SidFromString(capSid);
            logon = Pin(LogonSid(baseToken, out groups));
            int size = 0;
            CreateWellKnownSid(WinWorldSid, IntPtr.Zero, IntPtr.Zero, ref size);
            everyone = Marshal.AllocHGlobal(size);
            if (!CreateWellKnownSid(WinWorldSid, IntPtr.Zero, everyone, ref size)) throw Fail("CreateWellKnownSid");
            IntPtr[] sids = new IntPtr[] { cap, logon, everyone };
            int stride = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
            list = Marshal.AllocHGlobal(stride * sids.Length);
            for (int i = 0; i < sids.Length; i++)
            {
                Marshal.WriteIntPtr(list, i * stride, sids[i]);
                Marshal.WriteInt32(list, i * stride + IntPtr.Size, 0);
            }
            // Every logon-type SID the owner's token has enabled goes deny-only, whatever kind of session this is.
            uint disableCount = 0;
            List<IntPtr> present = new List<IntPtr>();
            try
            {
                foreach (string s in LogonTypeSids) if (HasEnabledSid(baseToken, s)) present.Add(SidFromString(s));
                if (present.Count > 0)
                {
                    disableList = Marshal.AllocHGlobal(stride * present.Count);
                    for (int i = 0; i < present.Count; i++)
                    {
                        Marshal.WriteIntPtr(disableList, i * stride, present[i]);
                        Marshal.WriteInt32(disableList, i * stride + IntPtr.Size, 0);
                    }
                    disableCount = (uint)present.Count;
                }
            }
            catch { foreach (IntPtr p in present) LocalFree(p); throw; }
            disabledSids = present;
            IntPtr restricted;
            if (!CreateRestrictedToken(baseToken, DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED, disableCount, disableList, 0, IntPtr.Zero,
                (uint)sids.Length, list, out restricted)) throw Fail("CreateRestrictedToken");
            try
            {
                SetDefaultDacl(restricted, logon);
                EnablePrivilege(restricted, "SeChangeNotifyPrivilege");
            }
            catch { CloseHandle(restricted); throw; }
            return restricted;
        }
        finally
        {
            CloseHandle(baseToken);
            if (groups != IntPtr.Zero) Marshal.FreeHGlobal(groups);
            if (cap != IntPtr.Zero) LocalFree(cap);
            if (logon != IntPtr.Zero) Marshal.FreeHGlobal(logon);
            if (everyone != IntPtr.Zero) Marshal.FreeHGlobal(everyone);
            if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
            foreach (IntPtr p in disabledSids) LocalFree(p);
            if (disableList != IntPtr.Zero) Marshal.FreeHGlobal(disableList);
        }
    }

    /// Restricted processes can start without a desktop only sometimes (STATUS_DLL_INIT_FAILED otherwise), and the default
    /// desktop must not be shared with them. So: a private desktop whose DACL names the logon SID, used as lpDesktop.
    private static IntPtr MakePrivateDesktop(IntPtr token, out string name)
    {
        name = "TetherSandboxDesktop-" + Guid.NewGuid().ToString("N");
        IntPtr desk = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, DESKTOP_ALL, IntPtr.Zero);
        if (desk == IntPtr.Zero) throw Fail("CreateDesktop");
        IntPtr groups = IntPtr.Zero, logon = IntPtr.Zero;
        IntPtr acl = IntPtr.Zero;
        try
        {
            IntPtr baseToken;
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, out baseToken)) throw Fail("OpenProcessToken");
            try { logon = Pin(LogonSid(baseToken, out groups)); } finally { CloseHandle(baseToken); }
            EXPLICIT_ACCESS[] ea = new EXPLICIT_ACCESS[1];
            ea[0].grfAccessPermissions = DESKTOP_ALL; ea[0].grfAccessMode = GRANT_ACCESS; ea[0].Trustee.ptstrName = logon;
            int code = SetEntriesInAcl(1, ea, IntPtr.Zero, out acl);
            if (code != 0) throw FailCode("SetEntriesInAcl(desktop)", code);
            code = SetSecurityInfo(desk, SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, acl, IntPtr.Zero);
            if (code != 0) throw FailCode("SetSecurityInfo(desktop)", code);
            return desk;
        }
        catch { CloseDesktop(desk); throw; }
        finally
        {
            if (acl != IntPtr.Zero) LocalFree(acl);
            if (groups != IntPtr.Zero) Marshal.FreeHGlobal(groups);
            if (logon != IntPtr.Zero) Marshal.FreeHGlobal(logon);
        }
    }

    private static IntPtr MakeKillJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw Fail("CreateJobObject");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr p = Marshal.AllocHGlobal(len);
        try
        {
            Marshal.StructureToPtr(info, p, false);
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, p, len)) throw Fail("SetInformationJobObject");
        }
        finally { Marshal.FreeHGlobal(p); }
        return job;
    }

    private static IntPtr InheritableStd(int which)
    {
        IntPtr h = GetStdHandle(which);
        if (h == IntPtr.Zero || h == new IntPtr(-1)) return IntPtr.Zero;
        SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        return h;
    }

    // ---- run ----
    private static int Run(string[] args, int start)
    {
        List<string> after;
        Dictionary<string, string> opts = ParseOptions(args, start, out after);
        string cap = CheckSid(Need(opts, "cap"));
        string cwd = Path.GetFullPath(Need(opts, "cwd"));
        if (!Directory.Exists(cwd)) throw new Exception("no such folder: " + cwd);
        string app, cmdline;
        string verbatim;
        if (opts.TryGetValue("verbatim", out verbatim))
        {
            app = Need(opts, "app");
            cmdline = verbatim;
        }
        else
        {
            if (after.Count == 0) throw new Exception("no program given after --");
            app = opts.ContainsKey("app") ? opts["app"] : after[0];
            cmdline = JoinArgs(after);
        }
        if (!Path.IsPathRooted(app)) throw new Exception("the program must be an absolute path: " + app);

        IntPtr token = MakeRestrictedToken(cap);
        string deskName;
        IntPtr desk = MakePrivateDesktop(token, out deskName);
        IntPtr job = MakeKillJob();
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try
        {
            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = "Winsta0\\" + deskName;
            si.dwFlags = (int)STARTF_USESTDHANDLES;
            si.hStdInput = InheritableStd(STD_INPUT_HANDLE);
            si.hStdOutput = InheritableStd(STD_OUTPUT_HANDLE);
            si.hStdError = InheritableStd(STD_ERROR_HANDLE);
            StringBuilder line = new StringBuilder(cmdline, Math.Max(cmdline.Length + 1, 32768));
            // Environment: null means the child gets this process's (already scrubbed) environment.
            if (!CreateProcessAsUser(token, app, line, IntPtr.Zero, IntPtr.Zero, true,
                CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED, IntPtr.Zero, cwd, ref si, out pi))
                throw Fail("CreateProcessAsUser(" + app + ")");
            if (!AssignProcessToJobObject(job, pi.hProcess))
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 1);
                throw FailCode("AssignProcessToJobObject", err);
            }
            ResumeThread(pi.hThread);
            WaitForSingleObject(pi.hProcess, INFINITE);
            uint code;
            if (!GetExitCodeProcess(pi.hProcess, out code)) throw Fail("GetExitCodeProcess");
            return unchecked((int)code);
        }
        finally
        {
            // Closing the job kills anything the program left running.
            CloseHandle(job);
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            CloseDesktop(desk);
            CloseHandle(token);
        }
    }
}
