' Lanza abrir-panel.ps1 sin mostrar ninguna ventana.
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\abrir-panel.ps1""", 0, False
