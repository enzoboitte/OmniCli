Output "/workspace/omni-code-cli/assets/demo.gif"
Require omnicli
Set Shell "bash"
Set FontFamily "DejaVu Sans Mono"
Set FontSize 18
Set Width 1380
Set Height 690
Set Padding 6
Set Margin 3
Set MarginFill "#8b949e"
Set Framerate 30
Set TypingSpeed 45ms
Set CursorBlink false
Set WaitTimeout 90s
Set Theme "GitHub Dark"

Env TERM "xterm-256color"

Hide
Type "clear && omnicli --no-update-check --bridge-script /opt/omnicli/agent-sdk/dist/bridge.js -C /workspace/omni-code-cli"
Enter
Wait+Screen /Type a message/
Sleep 3s
Show

Sleep 1s
Type "What problem does Omni Code CLI solve?"
Sleep 400ms
Enter
Wait+Screen /Agent SDK workflow/
Sleep 3s

Type "Amazing :) "
Sleep 3s

Hide
Ctrl+C
Sleep 500ms
