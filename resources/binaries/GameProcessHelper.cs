using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public class GameProcessHelper
{
    private const uint PROCESS_TERMINATE = 0x0001;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint STILL_ACTIVE = 259;
    private const uint WM_CLOSE = 0x0010;
    private const uint GW_OWNER = 4;
    private const uint WINSTA_ENUMDESKTOPS = 0x0001;
    private const uint WINSTA_READATTRIBUTES = 0x0002;
    private const uint DESKTOP_READOBJECTS = 0x0001;
    private const uint DESKTOP_ENUMERATE = 0x0040;
    private const long FileTimeEpochDiffMs = 11644473600000L;
    private const long CreationToleranceMs = 1000L;
    private static readonly uint SelfPid = (uint)Process.GetCurrentProcess().Id;
    private static readonly string[] ProtectedProcessNames = new string[]
    {
        "lsass.exe", "csrss.exe", "wininit.exe", "services.exe", "smss.exe", "winlogon.exe"
    };

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "QueryFullProcessImageNameW")]
    private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME lpCreationTime, out FILETIME lpExitTime, out FILETIME lpKernelTime, out FILETIME lpUserTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll")]
    private static extern void SetLastError(uint dwErrCode);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern IntPtr OpenWindowStation(string lpszWinSta, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll")]
    private static extern bool SetProcessWindowStation(IntPtr hWinSta);

    [DllImport("user32.dll")]
    private static extern bool CloseWindowStation(IntPtr hWinSta);

    [DllImport("user32.dll")]
    private static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll")]
    private static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    private class TargetSpec
    {
        public uint Pid;
        public long CreationMs;
        public string ExePath;
    }

    private class CloseContext
    {
        public uint Pid;
        public int WindowCount;
        public int PostedCount;
        public int LastError;
    }

    public static int Main(string[] args)
    {
        // 重定向时默认按 ANSI/OEM 输出，路径可能含中文，统一 UTF-8 且不带 BOM
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }

        if (args == null || args.Length == 0)
        {
            return WriteError("USAGE", "Usage: GameProcessHelper <list|close|kill> [options]");
        }

        string command = args[0].ToLowerInvariant();
        if (command == "list")
        {
            if (args.Length != 1) return WriteError("USAGE", "list takes no arguments");
            return CmdList();
        }

        TargetSpec spec;
        string parseError;
        if (!TryParseTargetArgs(args, 1, out spec, out parseError))
        {
            return WriteError("USAGE", parseError);
        }

        if (command == "close") return CmdClose(spec);
        if (command == "kill") return CmdKill(spec);

        return WriteError("USAGE", "Unknown command: " + args[0]);
    }

    private static int CmdList()
    {
        StringBuilder json = new StringBuilder(16384);
        json.Append("{\"ok\":true,\"processes\":[");
        Process[] procs = Process.GetProcesses();
        bool first = true;
        for (int i = 0; i < procs.Length; i++)
        {
            Process p = procs[i];
            try
            {
                uint pid = (uint)p.Id;
                string exePath = "";
                long creationMs = 0;
                bool accessible = false;

                IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (h != IntPtr.Zero)
                {
                    try
                    {
                        string path;
                        long ct;
                        if (TryReadIdentity(h, out path, out ct))
                        {
                            exePath = path;
                            creationMs = ct;
                            accessible = true;
                        }
                    }
                    finally
                    {
                        CloseHandle(h);
                    }
                }

                string name = "";
                if (accessible && !string.IsNullOrEmpty(exePath))
                {
                    try { name = Path.GetFileName(exePath); } catch { }
                }
                if (string.IsNullOrEmpty(name))
                {
                    try { name = p.ProcessName; } catch { name = ""; }
                    if (!string.IsNullOrEmpty(name) && !name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                    {
                        name += ".exe";
                    }
                }

                if (!first) json.Append(",");
                first = false;
                json.Append("{\"pid\":");
                json.Append(pid.ToString(CultureInfo.InvariantCulture));
                json.Append(",\"name\":\"");
                json.Append(EscapeJson(name));
                json.Append("\",\"exePath\":\"");
                json.Append(EscapeJson(exePath));
                json.Append("\",\"creationTimeMs\":");
                json.Append(creationMs.ToString(CultureInfo.InvariantCulture));
                json.Append(",\"accessible\":");
                json.Append(accessible ? "true" : "false");
                json.Append("}");
            }
            catch
            {
                // 单个进程查询失败不能中断整张列表
            }
            finally
            {
                try { p.Dispose(); } catch { }
            }
        }
        json.Append("]}");
        WriteJson(json.ToString());
        return 0;
    }

    private static int CmdClose(TargetSpec spec)
    {
        if (IsProtectedTarget(spec))
        {
            return WriteError("FAILED", "Refusing to target protected process");
        }

        string errorCode;
        string errorMsg;
        bool alreadyExited;
        IntPtr h = OpenTarget(spec, PROCESS_QUERY_LIMITED_INFORMATION, out errorCode, out errorMsg, out alreadyExited);
        if (h == IntPtr.Zero)
        {
            if (alreadyExited) return WriteAlreadyExited();
            return WriteError(errorCode, errorMsg);
        }

        try
        {
            CloseContext ctx = new CloseContext();
            ctx.Pid = spec.Pid;
            EnumWindowsProc callback = delegate(IntPtr hWnd, IntPtr lParam)
            {
                uint wpid;
                GetWindowThreadProcessId(hWnd, out wpid);
                if (wpid != ctx.Pid) return true;
                if (!IsWindowVisible(hWnd)) return true;
                if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;

                ctx.WindowCount++;
                SetLastError(0);
                if (PostMessage(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero))
                {
                    ctx.PostedCount++;
                }
                else
                {
                    int err = Marshal.GetLastWin32Error();
                    if (err != 0) ctx.LastError = err;
                }
                return true;
            };

            EnumWindows(callback, IntPtr.Zero);

            // Node 子进程偶发与交互桌面隔离时 EnumWindows 返回 0，按 ReloadHelper 的方式
            // 以最小权限临时切到 WinSta0\default 补一次枚举，结束后恢复旧窗口站并释放句柄
            if (ctx.WindowCount == 0)
            {
                IntPtr oldWinsta = IntPtr.Zero;
                IntPtr hWinsta = IntPtr.Zero;
                IntPtr hDesk = IntPtr.Zero;
                try
                {
                    oldWinsta = GetProcessWindowStation();
                    hWinsta = OpenWindowStation(
                        "WinSta0",
                        false,
                        WINSTA_ENUMDESKTOPS | WINSTA_READATTRIBUTES
                    );
                    if (
                        oldWinsta != IntPtr.Zero &&
                        hWinsta != IntPtr.Zero &&
                        SetProcessWindowStation(hWinsta)
                    )
                    {
                        hDesk = OpenDesktop(
                            "default",
                            0,
                            false,
                            DESKTOP_ENUMERATE | DESKTOP_READOBJECTS
                        );
                        if (hDesk != IntPtr.Zero)
                        {
                            EnumDesktopWindows(hDesk, callback, IntPtr.Zero);
                        }
                    }
                }
                catch { }
                finally
                {
                    if (oldWinsta != IntPtr.Zero)
                    {
                        if (!SetProcessWindowStation(oldWinsta))
                        {
                            // 恢复失败无替代窗口站可用，继续关闭本次打开的句柄
                        }
                    }
                    if (hDesk != IntPtr.Zero)
                    {
                        if (!CloseDesktop(hDesk))
                        {
                            // 句柄只能尝试关闭一次
                        }
                    }
                    if (hWinsta != IntPtr.Zero)
                    {
                        if (!CloseWindowStation(hWinsta))
                        {
                            // 句柄只能尝试关闭一次
                        }
                    }
                }
            }

            uint exitCode;
            if (GetExitCodeProcess(h, out exitCode) && exitCode != STILL_ACTIVE)
            {
                return WriteAlreadyExited();
            }

            if (ctx.PostedCount > 0)
            {
                StringBuilder ok = new StringBuilder();
                ok.Append("{\"ok\":true,\"outcome\":\"wm_close_sent\",\"windowCount\":");
                ok.Append(ctx.PostedCount.ToString(CultureInfo.InvariantCulture));
                ok.Append("}");
                WriteJson(ok.ToString());
                return 0;
            }

            if (ctx.WindowCount == 0)
            {
                return WriteError("NO_WINDOW", "No visible unowned top-level window for process");
            }
            if (ctx.LastError == 5)
            {
                return WriteError("ACCESS_DENIED", "PostMessage rejected (UIPI)");
            }
            return WriteError("FAILED", "PostMessage failed: " + ctx.LastError.ToString(CultureInfo.InvariantCulture));
        }
        finally
        {
            CloseHandle(h);
        }
    }

    private static int CmdKill(TargetSpec spec)
    {
        if (IsProtectedTarget(spec))
        {
            return WriteError("FAILED", "Refusing to target protected process");
        }

        string errorCode;
        string errorMsg;
        bool alreadyExited;
        IntPtr h = OpenTarget(spec, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, out errorCode, out errorMsg, out alreadyExited);
        if (h == IntPtr.Zero)
        {
            if (alreadyExited) return WriteAlreadyExited();
            return WriteError(errorCode, errorMsg);
        }

        try
        {
            SetLastError(0);
            if (!TerminateProcess(h, 1))
            {
                int err = Marshal.GetLastWin32Error();
                uint exitCode;
                if (GetExitCodeProcess(h, out exitCode) && exitCode != STILL_ACTIVE)
                {
                    return WriteAlreadyExited();
                }
                if (err == 5)
                {
                    return WriteError("ACCESS_DENIED", "TerminateProcess denied");
                }
                return WriteError("FAILED", "TerminateProcess failed: " + err.ToString(CultureInfo.InvariantCulture));
            }

            WriteJson("{\"ok\":true,\"outcome\":\"terminated\"}");
            return 0;
        }
        finally
        {
            CloseHandle(h);
        }
    }

    private static IntPtr OpenTarget(TargetSpec spec, uint access, out string errorCode, out string errorMsg, out bool alreadyExited)
    {
        errorCode = null;
        errorMsg = null;
        alreadyExited = false;

        IntPtr h = OpenProcess(access, false, spec.Pid);
        if (h == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            if (err == 87 || err == 1168 || !ProcessExists(spec.Pid))
            {
                alreadyExited = true;
                errorCode = "ALREADY_EXITED";
                errorMsg = "Process does not exist";
                return IntPtr.Zero;
            }
            if (err == 5)
            {
                errorCode = "ACCESS_DENIED";
                errorMsg = "OpenProcess denied";
                return IntPtr.Zero;
            }
            errorCode = "FAILED";
            errorMsg = "OpenProcess failed: " + err.ToString(CultureInfo.InvariantCulture);
            return IntPtr.Zero;
        }

        uint exitCode;
        if (GetExitCodeProcess(h, out exitCode) && exitCode != STILL_ACTIVE)
        {
            CloseHandle(h);
            alreadyExited = true;
            errorCode = "ALREADY_EXITED";
            errorMsg = "Process already exited";
            return IntPtr.Zero;
        }

        if (!ValidateIdentity(h, spec, out errorCode, out errorMsg))
        {
            CloseHandle(h);
            return IntPtr.Zero;
        }

        return h;
    }

    private static bool ValidateIdentity(IntPtr hProcess, TargetSpec spec, out string errorCode, out string errorMsg)
    {
        errorCode = null;
        errorMsg = null;

        string actualPath;
        long actualCreationMs;
        if (!TryReadIdentity(hProcess, out actualPath, out actualCreationMs))
        {
            int err = Marshal.GetLastWin32Error();
            if (err == 5)
            {
                errorCode = "ACCESS_DENIED";
                errorMsg = "Query process identity denied";
            }
            else
            {
                errorCode = "FAILED";
                errorMsg = "Query process identity failed: " + err.ToString(CultureInfo.InvariantCulture);
            }
            return false;
        }

        if (!PathsEqual(actualPath, spec.ExePath))
        {
            errorCode = "IDENTITY_MISMATCH";
            errorMsg = "Process image path mismatch";
            return false;
        }

        string actualName = "";
        try { actualName = Path.GetFileName(actualPath); } catch { }
        if (spec.Pid == SelfPid || IsProtectedProcessName(actualName))
        {
            errorCode = "FAILED";
            errorMsg = "Refusing to target protected process";
            return false;
        }

        long diff = actualCreationMs - spec.CreationMs;
        if (diff < 0) diff = -diff;
        if (diff > CreationToleranceMs)
        {
            errorCode = "IDENTITY_MISMATCH";
            errorMsg = "Process creation time mismatch";
            return false;
        }

        return true;
    }

    private static bool TryReadIdentity(IntPtr hProcess, out string exePath, out long creationMs)
    {
        exePath = "";
        creationMs = 0;

        StringBuilder sb = new StringBuilder(32768);
        uint size = (uint)sb.Capacity;
        if (!QueryFullProcessImageNameW(hProcess, 0, sb, ref size))
        {
            return false;
        }
        if (sb.Length == 0)
        {
            return false;
        }

        FILETIME creation;
        FILETIME exit;
        FILETIME kernel;
        FILETIME user;
        if (!GetProcessTimes(hProcess, out creation, out exit, out kernel, out user))
        {
            return false;
        }

        exePath = sb.ToString();
        creationMs = FileTimeToUnixMs(creation);
        return true;
    }

    private static long FileTimeToUnixMs(FILETIME ft)
    {
        long value = ((long)ft.dwHighDateTime << 32) | (long)ft.dwLowDateTime;
        return value / 10000L - FileTimeEpochDiffMs;
    }

    private static bool PathsEqual(string a, string b)
    {
        return string.Equals(NormalizeWinPath(a), NormalizeWinPath(b), StringComparison.OrdinalIgnoreCase);
    }

    private static string NormalizeWinPath(string p)
    {
        if (p == null) return "";
        string s = p.Trim().Replace('/', '\\');
        if (s.Length == 0) return "";
        if (s.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
        {
            s = @"\\" + s.Substring(8);
        }
        else if (s.StartsWith(@"\\?\", StringComparison.Ordinal))
        {
            s = s.Substring(4);
        }
        try
        {
            if (s.Length > 0) s = Path.GetFullPath(s);
        }
        catch
        {
            // 保守：保持已替换斜杠与前缀剥离后的字符串
        }
        s = s.Replace('/', '\\');
        if (s.Length > 3) s = s.TrimEnd('\\');
        return s;
    }

    private static bool IsProtectedProcessName(string name)
    {
        if (string.IsNullOrEmpty(name)) return false;
        string n = name;
        if (!n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) n += ".exe";
        for (int i = 0; i < ProtectedProcessNames.Length; i++)
        {
            if (string.Equals(n, ProtectedProcessNames[i], StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsProtectedTarget(TargetSpec spec)
    {
        if (spec == null) return true;
        if (spec.Pid == SelfPid) return true;
        try
        {
            using (Process p = Process.GetProcessById((int)spec.Pid))
            {
                if (IsProtectedProcessName(p.ProcessName)) return true;
            }
        }
        catch
        {
            // 进程不存在或无法查询时交由 OpenProcess 走 already_exited / ACCESS_DENIED
        }
        return false;
    }

    private static bool ProcessExists(uint pid)
    {
        try
        {
            Process p = Process.GetProcessById((int)pid);
            if (p == null) return false;
            bool exited = false;
            try { exited = p.HasExited; } catch { }
            p.Dispose();
            return !exited;
        }
        catch
        {
            return false;
        }
    }

    private static bool TryParseTargetArgs(string[] args, int startIndex, out TargetSpec spec, out string error)
    {
        spec = new TargetSpec();
        error = null;
        bool hasPid = false;
        bool hasCreation = false;
        bool hasPath = false;

        for (int i = startIndex; i < args.Length; i++)
        {
            string token = args[i];
            string key = token;
            string value = null;
            int eq = token.IndexOf('=');
            if (eq > 0)
            {
                key = token.Substring(0, eq);
                value = token.Substring(eq + 1);
            }

            if (key != "--pid" && key != "--creation-ms" && key != "--exe-path")
            {
                error = "Unknown argument: " + token;
                return false;
            }

            if (value == null)
            {
                if (i + 1 >= args.Length)
                {
                    error = "Missing value for " + key;
                    return false;
                }
                value = args[++i];
            }

            if (key == "--pid")
            {
                if (hasPid) { error = "Duplicate --pid"; return false; }
                uint pid;
                if (!uint.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out pid) || pid == 0)
                {
                    error = "Invalid --pid";
                    return false;
                }
                spec.Pid = pid;
                hasPid = true;
            }
            else if (key == "--creation-ms")
            {
                if (hasCreation) { error = "Duplicate --creation-ms"; return false; }
                long created;
                if (!long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out created) || created <= 0)
                {
                    error = "Invalid --creation-ms";
                    return false;
                }
                spec.CreationMs = created;
                hasCreation = true;
            }
            else if (key == "--exe-path")
            {
                if (hasPath) { error = "Duplicate --exe-path"; return false; }
                if (string.IsNullOrEmpty(value) || value.Trim().Length == 0)
                {
                    error = "Invalid --exe-path";
                    return false;
                }
                spec.ExePath = value;
                hasPath = true;
            }
        }

        if (!hasPid) { error = "Missing --pid"; return false; }
        if (!hasCreation) { error = "Missing --creation-ms"; return false; }
        if (!hasPath) { error = "Missing --exe-path"; return false; }
        return true;
    }

    private static int WriteAlreadyExited()
    {
        WriteJson("{\"ok\":true,\"outcome\":\"already_exited\"}");
        return 0;
    }

    private static int WriteError(string code, string message)
    {
        WriteJson("{\"ok\":false,\"code\":\"" + EscapeJson(code) + "\",\"error\":\"" + EscapeJson(message) + "\"}");
        return code == "USAGE" ? 2 : 1;
    }

    private static void WriteJson(string s)
    {
        Console.Out.Write(s);
        Console.Out.Write("\n");
        Console.Out.Flush();
    }

    private static string EscapeJson(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        StringBuilder sb = new StringBuilder(s.Length + 8);
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            switch (c)
            {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < ' ')
                    {
                        sb.Append("\\u");
                        sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(c);
                    }
                    break;
            }
        }
        return sb.ToString();
    }
}
