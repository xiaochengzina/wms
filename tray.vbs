' Start the WMS tray control panel (no console window).
'
' This script is intentionally ASCII-only: Windows Script Host reads .vbs files
' using the system ANSI code page, so non-ASCII characters here would be garbled.
' The same applies to the file NAME, because startup .bat files reference it.

Option Explicit

Dim fso, sh, baseDir, ps1, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = baseDir

ps1 = baseDir & "\scripts\tray.ps1"
If Not fso.FileExists(ps1) Then
  MsgBox "Cannot find scripts\tray.ps1" & vbCrLf & _
         "The package may be incomplete.", 16, "WMS"
  WScript.Quit 1
End If

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """"

' 0 = hidden window, False = do not wait
sh.Run cmd, 0, False
