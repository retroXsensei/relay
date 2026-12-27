' Runs launch.bat without a console window.
Set shell = CreateObject("WScript.Shell")
folder = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
shell.Environment("PROCESS")("RELAY_HIDDEN") = "1"
code = shell.Run("""" & folder & "\launch.bat""", 0, True)
If code <> 0 Then MsgBox "Relay could not start. See logs\daemon.log in " & folder, 48, "Relay"
