import { execFile } from 'child_process';

/** Only Windows lets a page ask for this without extra tools. */
export const canFocusWindows = process.platform === 'win32';

// Walks up from the agent's process to the first one with a window: the terminal, editor or desktop app.
const SCRIPT = `
$id = [int]$env:ATTENTION_PID
for ($step = 0; $step -lt 12 -and $id; $step++) {
    $process = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($process -and $process.MainWindowHandle -ne 0) {
        if ((New-Object -ComObject WScript.Shell).AppActivate($id)) { $process.ProcessName; exit 0 }
        exit 3
    }
    $id = (Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property ParentProcessId).ParentProcessId
}
exit 2`;

/** Brings the window that holds a process to the front. A terminal keeps the tab that was open in it. */
export function focusWindowOf(pid: number): Promise<void> {
    return new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
            env: { ...process.env, ATTENTION_PID: String(pid) }, windowsHide: true, timeout: 10_000,
        }, error => error ? reject(new Error(error.code === 2 ? 'This session has no window' : 'Windows did not allow the window to come to the front')) : resolve());
    });
}
