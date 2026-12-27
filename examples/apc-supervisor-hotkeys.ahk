#Requires AutoHotkey v2.0
#SingleInstance Force

; Optional AutoHotkey v2 aliases for the operator-only supervision commands.
; Place this file anywhere, then set ApcRoot to the extracted project path.
ApcRoot := "C:\ABSOLUTE\PATH\agent-personal-controller"
Cli := 'node "' ApcRoot '\dist\cli\client.js" '

F13::RunWait(Cli 'panic "F13 supervision hotkey"', ApcRoot, "Hide")
F14::RunWait(Cli 'resume-all', ApcRoot, "Hide")
F15::Run(Cli 'open-dashboard', ApcRoot, "Hide")
^+F16::RunWait(Cli 'end-all "Ctrl+Shift+F16 emergency end"', ApcRoot, "Hide")
