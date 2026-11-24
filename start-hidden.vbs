' Start the WMS server in the background (no console window).
' Double-click this file. To stop the server, run the 'stop service' bat file.
'
' This script is intentionally ASCII-only: Windows Script Host reads .vbs files
' using the system ANSI code page, so non-ASCII characters here would be garbled.

Option Explicit

Dim fso, sh, baseDir, nodeExe, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = baseDir

' Use the bundled runtime when present (green/portable build), otherwise system node.
nodeExe = baseDir & "\runtime\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

If Not fso.FileExists(baseDir & "\scripts\launch-hidden.mjs") Then
  MsgBox "Cannot find scripts\launch-hidden.mjs" & vbCrLf & _
         "The package may be incomplete.", 16, "WMS"
  WScript.Quit 1
End If

cmd = """" & nodeExe & """ """ & baseDir & "\scripts\launch-hidden.mjs"""

' 0 = hidden window, False = do not wait
sh.Run cmd, 0, False
