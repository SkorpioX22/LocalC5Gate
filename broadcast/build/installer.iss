[Setup]
AppId=LocalC5Gate
AppName=LocalC5Gate
AppVersion={#AppVersion}
AppPublisher=SkorpioX22
AppPublisherURL=https://github.com/SkorpioX22/LocalC5Gate
AppSupportURL=https://github.com/SkorpioX22/LocalC5Gate/issues
AppUpdatesURL=https://github.com/SkorpioX22/LocalC5Gate/releases/latest
DefaultDirName={localappdata}\Programs\LocalC5Gate
DefaultGroupName=LocalC5Gate
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
AppMutex=Local\LocalC5GateInstalledLauncher
UninstallDisplayIcon={app}\LocalC5Gate.exe
SetupIconFile=..\launcher\assets\app.ico
OutputDir=..\dist
OutputBaseFilename=LocalC5Gate-Setup-{#AppVersion}-x64
WizardStyle=modern
Compression=lzma2
SolidCompression=yes

[Files]
Source: "..\dist\LocalC5Gate.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\LICENSE"; DestDir: "{app}"; DestName: "LocalC5Gate-LICENSE.txt"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#NodeLicense}"; DestDir: "{app}"; DestName: "Node-LICENSE.txt"; Flags: ignoreversion

[Icons]
Name: "{group}\LocalC5Gate"; Filename: "{app}\LocalC5Gate.exe"

[Run]
Filename: "{app}\LocalC5Gate.exe"; Description: "Launch LocalC5Gate"; Flags: nowait postinstall skipifsilent; Check: CanLaunch

[Code]
function CanLaunch: Boolean;
begin
  Result := not CheckForMutexes('Local\FPVGateBroadcastLauncher');
end;
