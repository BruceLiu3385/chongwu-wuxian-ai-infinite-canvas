#define AppName "崇伍无限画布"
#define LauncherArgs "-NoProfile -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File"
#define PublisherUrl "https://github.com/BruceLiu3385/chongwu-wuxian-ai-infinite-canvas"

[Setup]
AppId={{72845B88-26B7-470D-A8ED-56B1FCF4C02D}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=Chongwu Canvas
AppPublisherURL={#PublisherUrl}
AppSupportURL={#PublisherUrl}/issues
AppUpdatesURL={#PublisherUrl}/releases/latest
VersionInfoVersion={#AppVersion}
VersionInfoDescription=Chongwu Canvas Windows Setup
DefaultDirName={localappdata}\Programs\ChongwuCanvas
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.17763
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
CloseApplications=no
RestartApplications=no
UninstallDisplayName={#AppName}

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut / 创建桌面快捷方式"; Flags: unchecked

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "{#LauncherArgs} ""{app}\chongwu\launch.ps1"""; WorkingDir: "{app}"
Name: "{autodesktop}\{#AppName}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "{#LauncherArgs} ""{app}\chongwu\launch.ps1"""; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "{#LauncherArgs} ""{app}\chongwu\launch.ps1"""; Description: "Launch {#AppName} / 打开崇伍无限画布"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent runhidden

[Code]
function StopInstalledCanvas(): Boolean;
var
  Marker, StopScript, PowerShell: String;
  Reply: Integer;
begin
  Marker := ExpandConstant('{app}\chongwu\installed.marker');
  StopScript := ExpandConstant('{app}\chongwu\stop.ps1');
  Result := True;
  if not FileExists(Marker) then
    Exit;
  PowerShell := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
  if not FileExists(StopScript) then
  begin
    Result := False;
    Exit;
  end;
  Result := Exec(PowerShell, '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + StopScript + '"',
    ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Reply) and (Reply = 0);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not StopInstalledCanvas() then
    Result := '请退出崇伍无限画布后重试。 Close Chongwu Canvas and try again.';
end;

function InitializeUninstall(): Boolean;
begin
  Result := StopInstalledCanvas();
  if not Result then
    SuppressibleMsgBox('请退出崇伍无限画布后重试。 Close Chongwu Canvas and try again.', mbError, MB_OK, IDOK);
end;
