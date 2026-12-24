import { execFile } from 'child_process';

/** Only Windows lets a page ask for this without extra tools. */
export const canFocusWindows = process.platform === 'win32';

// Walks up from the agent's process to the first one with a window: the terminal, editor or desktop app.
// Windows reuses process ids, so a "parent" that is younger than its child is a stranger. The desktop's own
// process, explorer.exe, starts most programs and holds none of them.
// Windows keeps a background program from raising a window, but restoring a minimised one does raise it.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
$id = [int]$env:ATTENTION_PID
$born = $null
for ($step = 0; $step -lt 12 -and $id; $step++) {
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property Name, ParentProcessId, CreationDate
    if (-not $info -or $info.Name -eq 'explorer.exe' -or ($born -and $info.CreationDate -gt $born)) { exit 2 }
    $process = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($process -and $process.MainWindowHandle -ne 0) {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        $window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
        $pattern = $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
        $wasMaximized = $pattern.Current.WindowVisualState -eq 'Maximized'
        if ($pattern.Current.WindowVisualState -ne 'Minimized') { $pattern.SetWindowVisualState('Minimized') }
        for ($wait = 0; $wait -lt 40 -and $pattern.Current.WindowVisualState -ne 'Minimized'; $wait++) { Start-Sleep -Milliseconds 25 }
        if ($wasMaximized) { $pattern.SetWindowVisualState('Maximized') } else { $pattern.SetWindowVisualState('Normal') }
        exit 0
    }
    $born = $info.CreationDate
    $id = $info.ParentProcessId
}
exit 2`;

/** Brings the window that holds a process to the front. A terminal keeps the tab that was open in it. */
export function focusWindowOf(pid: number): Promise<void> {
    return new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
            env: { ...process.env, ATTENTION_PID: String(pid) }, windowsHide: true, timeout: 10_000,
        }, error => error ? reject(new Error(error.code === 2 ? 'The window of this session could not be found' : 'Windows did not allow the window to come to the front')) : resolve());
    });
}
