; Inno Setup 6 安装脚本：生成单文件 Windows 安装包（无需管理员权限）。
#ifndef MyAppVersion
  #define MyAppVersion "0.2.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\pi-mcp-bridge"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif

[Setup]
AppId={{8D6B6D4E-428C-4D25-8E09-2C3E18A0F4B2}
AppName=pi-mcp-bridge
AppVersion={#MyAppVersion}
AppPublisher=pi-mcp-bridge
DefaultDirName={autopf}\pi-mcp-bridge
DefaultGroupName=pi-mcp-bridge
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=pi-mcp-bridge-v{#MyAppVersion}-win-x64-setup
SetupIconFile=pi-mcp-bridge.ico
UninstallDisplayIcon={app}\pi-mcp-bridge.exe
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\pi-mcp-bridge"; Filename: "{app}\pi-mcp-bridge.exe"
Name: "{group}\Uninstall pi-mcp-bridge"; Filename: "{uninstallexe}"
Name: "{autodesktop}\pi-mcp-bridge"; Filename: "{app}\pi-mcp-bridge.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\pi-mcp-bridge.exe"; Description: "Launch pi-mcp-bridge"; Flags: nowait postinstall skipifsilent
