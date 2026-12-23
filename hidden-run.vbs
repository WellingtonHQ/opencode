' hidden-run.vbs: run its single command-line argument in a hidden window
' (window style 0). Used by the unattended install scheduled task so no
' console window pops up over the user's session.
Set sh = CreateObject("WScript.Shell")
sh.Run WScript.Arguments(0), 0, True