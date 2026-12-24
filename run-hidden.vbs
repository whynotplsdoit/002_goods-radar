' 작업 스케줄러가 실행하는 파일: 검은 명령 창 없이 새 글 감시(npm run watch)를 실행합니다.
' 실행 결과는 data\watch-out.txt, 수집 기록은 data\crawl-log.txt 에 남습니다.
Set fso = CreateObject("Scripting.FileSystemObject")
projectDir = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FolderExists(projectDir & "\data") Then fso.CreateFolder(projectDir & "\data")

' 실행 결과 파일을 다른 프로그램이 잡고 있으면 기록을 못 남겨 수집이 바로 끝나므로,
' 열 수 있는 파일(watch-out.txt, watch-out-2.txt, ...)을 골라 씁니다.
outName = "watch-out.txt"
For i = 2 To 9
  On Error Resume Next
  Set f = fso.OpenTextFile(projectDir & "\data\" & outName, 8, True)
  opened = (Err.Number = 0)
  Err.Clear
  On Error GoTo 0
  If opened Then
    f.Close
    Exit For
  End If
  outName = "watch-out-" & i & ".txt"
Next

Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = projectDir
' 0 = 창 숨김, True = 끝날 때까지 기다림 (작업 스케줄러가 겹쳐 실행하지 않도록)
' 작업 스케줄러는 낮은 우선순위로 띄워서, PC가 바쁘면 수집이 계속 밀립니다.
' start /normal 로 수집(npm, node, 브라우저)만 보통 우선순위로 올립니다.
' npm.cmd 를 start 로 바로 띄우면 명령 창이 끝나도 안 닫혀 기록 파일을 계속 잡고 있으므로 cmd /c 로 감쌉니다.
shell.Run "cmd /c start """" /normal /b /wait cmd /c npm.cmd run watch -- --hidden >> data\" & outName & " 2>&1", 0, True
