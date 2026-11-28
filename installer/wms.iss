; WMS 安装程序 —— Inno Setup 6 脚本
;
; 编译由 scripts/package-installer.mjs 做（`npm run release` 里自动跑），不要手工调 ISCC：
; 源目录必须是**整包那一份暂存目录**（release/wms-<版本>-green），和绿色包、薄升级包同源。
; 另起一份文件清单就会漂，这是本仓库一再犯过的错（《安装说明.txt》里那个指向 tsx 的 .bat 就是它）。
;
; 为什么要有这个安装程序：最终用户是不懂技术的人。旧形态是"解压 + 读《安装说明.txt》+
; 右键管理员跑 open-firewall.ps1 + 记住别放网盘目录"，那全是服务端形态漏给使用者的动作。
; 验收口径：双击 Setup.exe → 下一步 ×3 → 完成，之后浏览器能打开，重启电脑还能用。
;
; 三条硬边界（这个文件里最要紧的东西，改动前先读懂）：
;   1. **绝不动 data\**：整包递归排除 data/backups/logs，库文件单独一行带 onlyifdoesntexist。
;      覆盖安装因此保留现场数据；卸载默认也保留（要删必须显式确认）。
;   2. **动手之前先优雅停服**：PrepareToInstall 里跑 scripts\stop-server.mjs（它先打
;      /api/system/shutdown 做 WAL 检查点，实在不行才 taskkill）。不停服的后果是
;      服务进程占着 node_modules\.prisma\client\query_engine-*.dll.node，那正是要替换的文件之一，
;      于是"库是新 schema、Client 是旧的"，每个接口 500（运维手册 1.5 那个坑的装机版）。
;   3. **开机自启不自己拼第二套**：勾选框只是决定"要不要调一次 autostart-cli.mjs on"。
;      落点、失效判定、清理旧启动脚本的口径全在 src/shared/autostart.ts 一份里。
;      Setup 已经是提权进程，那条命令继承同一个令牌，所以写 HKLM 不会再弹第二次 UAC ——
;      这正是"装的时候顺手把自启办好"能做到而网页上做不到那件事的原因。
;
; AppId 一旦发布就不许改：改了 Inno 会把新版本当成**另一个产品**装到旁边，
; 控制面板里出现两条卸载项，老那份的快捷方式和注册表项没人清。

#define MyAppName "笔记本仓库管理系统"

[Setup]
AppId={{7E2C51A8-4A3F-4F1B-9E7D-0C6B2A5D1F84}
AppName={#MyAppName}
AppVersion={#Version}
AppVerName={#MyAppName} v{#Version}
DefaultGroupName={#MyAppName}
DefaultDirName={code:PickDir}
DisableProgramGroupPage=yes
AllowNoIcons=yes
; HKLM 启动项、防火墙规则、所有用户的快捷方式 —— 这三样都要管理员
PrivilegesRequired=admin
; 只有 64 位：包里的 runtime\node.exe 与 Prisma 引擎都是 x64；32 位系统上装了也是起不来
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutDir}
OutputBaseFilename={#OutBase}
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={app}\WMS-Tray.exe
; 让 Inno 认出正在跑的托盘（托盘里的 Mutex 名是 Local\WMS_Tray_App，Inno 两种前缀都试）
AppMutex=WMS_Tray_App
CloseApplications=yes
RestartApplications=no

[Tasks]
; 三个都默认勾上：办公室那台机器要"重启后还在"，也要"别的电脑能打开"。
; 注意 [Tasks] **没有** `checked` 这个 flag（Inno 6.7.3 会直接报"unknown flag"）——
; 默认就是勾上的，要默认不勾才写 `unchecked`。卸载那一步的删数据确认在 [Code] 里
; （Inno 的卸载向导没有任务勾选页，只能是一个确认框）。
Name: "autostart"; Description: "开机自动启动（登录后右下角出现托盘图标，不用再点一次授权）"; GroupDescription: "启动方式："
Name: "firewall"; Description: "允许局域网其它电脑访问（放行防火墙 TCP 80 / 443）"; GroupDescription: "网络："
Name: "desktopicon"; Description: "在桌面创建「打开系统」图标"; GroupDescription: "附加任务："

[Files]
; 整包内容递归进 {app}。排除的三个目录都是**现场数据**：data 是全部业务数据本身，
; backups 是历史快照，logs 是排障线索 —— 覆盖安装绝不能碰它们。
Source: "{#SrcDir}\*"; DestDir: "{app}"; Excludes: "data\*,backups\*,logs\*"; \
  Flags: recursesubdirs createallsubdirs ignoreversion
; 内置库只在"这台机器还没有库"时才放（第一次安装）。已有时一个字都不改。
Source: "{#SrcDir}\data\wms.db"; DestDir: "{app}\data"; Flags: onlyifdoesntexist
; 模板库给「重置数据」用，可以安全覆盖（它本来就该等于当前 schema 的空库）
Source: "{#SrcDir}\data\wms-template.db"; DestDir: "{app}\data"; Flags: ignoreversion

[Dirs]
; 管理员装出来的目录，Users 组未必有写权限；症状是"装完能打开页面，一入库就 500"。
; 这里声明式地给上写权限（Inno 内部就是 icacls），三个目录都要：服务写 data，
; 备份写 backups，托盘写 logs。
Name: "{app}\data"; Permissions: users-modify
Name: "{app}\backups"; Permissions: users-modify
Name: "{app}\logs"; Permissions: users-modify

[INI]
; 桌面/开始菜单的"打开系统"是一个 .url（Internet 快捷方式），不是 .lnk：
; 它直接指向本机地址，双击就是浏览器打开系统，不需要托盘在跑。
; 地址里的端口从装好的 .env 读，默认 80（80 时不显示端口，链接更干净）
Filename: "{autodesktop}\打开系统.url"; Section: "InternetShortcut"; Key: "URL"; String: {code:LocalUrl}; Tasks: desktopicon
Filename: "{group}\打开系统.url"; Section: "InternetShortcut"; Key: "URL"; String: {code:LocalUrl}

[Icons]
Name: "{group}\打开托盘（右下角图标）"; Filename: "{app}\WMS-Tray.exe"; WorkingDir: "{app}"
Name: "{group}\停止服务"; Filename: "{app}\runtime\node.exe"; Parameters: """scripts\stop-server.mjs"""; WorkingDir: "{app}"
Name: "{group}\查看运行日志"; Filename: "notepad.exe"; Parameters: """{app}\logs\server.log"""; WorkingDir: "{app}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"

[Run]
; 防火墙复用 scripts\open-firewall.ps1 —— 不另写一条 netsh：那个脚本已经是"已存在就跳过"的
; 幂等实现，且两处各写一遍正是这个仓库吃过的那类错
Filename: "powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\scripts\open-firewall.ps1"""; \
  StatusMsg: "正在放行防火墙（TCP 80 / 443）…"; Check: WizardIsTaskSelected('firewall')
; 自启走同一份实现；Setup 已提权，继承令牌的这一次不需要再点 UAC
Filename: "{app}\runtime\node.exe"; Parameters: "scripts\autostart-cli.mjs on"; WorkingDir: "{app}"; \
  StatusMsg: "正在设置开机自动启动…"; Check: WizardIsTaskSelected('autostart')
Filename: "{app}\WMS-Tray.exe"; WorkingDir: "{app}"; Description: "立即启动（右下角出现托盘图标，浏览器会自动能打开 http://localhost）"; \
  Flags: postinstall nowait skipifsilent

[Code]
var
  DeleteDataRequested: Boolean;

{ 默认安装目录按他定的口径：D:\WMS。没有 D 盘的机器退回系统盘。 }
function PickDir(Param: String): String;
begin
  if DirExists('D:\') then
    Result := 'D:\WMS'
  else
    Result := ExpandConstant('{sd}\WMS');
end;

{ .env 里的 PORT；80 时给出干净的地址 }
function LocalUrl(Param: String): String;
var
  Lines: TArrayOfString;
  I: Integer;
  Line: String;
  Port: String;
begin
  Port := '80';
  if LoadStringsFromFile(ExpandConstant('{app}\.env'), Lines) then
    for I := 0 to GetArrayLength(Lines) - 1 do
    begin
      Line := Trim(Lines[I]);
      if (Copy(Line, 1, 4) = 'PORT') and (Pos('=', Line) > 0) then
        Port := Trim(Copy(Line, Pos('=', Line) + 1, Length(Line)));
    end;
  StringChange(Port, '"', '');
  if Port = '80' then
    Result := 'http://localhost'
  else
    Result := 'http://localhost:' + Port;
end;

{ 换文件之前必须让服务松手：它占着 Prisma 查询引擎 DLL，而那个文件在本次要替换的清单里。
  走 stop-server.mjs 而不是 taskkill —— 它会先打 /api/system/shutdown 做 WAL 检查点。
  服务本来就没在跑时这个脚本也只是打印一句"没有发现正在运行的服务"，退出码 0。 }
procedure StopServiceBeforeSwap(const Where: String);
var
  ResultCode: Integer;
  NodeExe, Script: String;
begin
  NodeExe := ExpandConstant('{app}\runtime\node.exe');
  Script := ExpandConstant('{app}\scripts\stop-server.mjs');
  if (not FileExists(NodeExe)) or (not FileExists(Script)) then
  begin
    Log(Where + '：没找到本机停止脚本（首次安装？），跳过');
    Exit;
  end;
  if not Exec(NodeExe, '"' + Script + '"', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Log(Where + '：停止脚本没能跑起来（退出码 ' + IntToStr(ResultCode) + '），继续由 Inno 处理被占用的文件');
  { 句柄释放要一点点时间，尤其是 WAL 检查点正在合并大 -wal 的时候 }
  Sleep(2000);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  NeedsRestart := False;
  if FileExists(ExpandConstant('{app}\WMS-Tray.exe')) then
  begin
    Log('升级/覆盖安装：先优雅停止服务');
    StopServiceBeforeSwap('PrepareToInstall');
  end;
end;

{ 卸载默认**不删数据**（Inno 只删自己装过的文件，data/backups/logs 都不在清单里）。
  要删必须显式确认，而且这句话得让人看清是不可恢复的 —— 这里只能是确认框：
  Inno 的卸载向导没有"任务勾选页"这种东西，别以为漏做了一个复选框。 }
function InitializeUninstall(): Boolean;
begin
  Result := True;
  StopServiceBeforeSwap('InitializeUninstall');
  if WizardSilent then
    begin
      { 静默卸载（脚本、运维批量清理、自检工装）一律**保留数据**。
        MsgBox 在静默模式下照样会弹出来等人点 —— 没人点就永远卡在那儿，
        而卡住的卸载看起来像"卸载程序坏了"。所以这里不问，直接选最保守的那一支。
        注意 6.7.3 的 Pascal 里只有 WizardSilent 这一个开关（IsUninstallSilent / IsInstallSilent
        都不存在，写上去是"Unknown identifier"），它同时反映安装与卸载的 /SILENT。 }
      Log('静默卸载：保留 data/backups/logs');
      DeleteDataRequested := False;
      Exit;
    end;
  DeleteDataRequested := MsgBox(
    '卸载只删除程序文件，不会动这些数据：' + #13#10 + #13#10 +
    '  ' + ExpandConstant('{app}\data') + '    ← 全部业务数据（数据库就在这里）' + #13#10 +
    '  ' + ExpandConstant('{app}\backups') + '  ← 自动备份' + #13#10 +
    '  ' + ExpandConstant('{app}\logs') + '    ← 运行日志' + #13#10 + #13#10 +
    '要不要把它们一起删掉？' + #13#10 +
    '选了「是」这些文件就没了，**不可恢复**；要留着（推荐）就点「否」。',
    mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Dirs: TArrayOfString;
  I: Integer;
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  if not DeleteDataRequested then
  begin
    Log('按用户选择保留 data/backups/logs');
    Exit;
  end;
  SetArrayLength(Dirs, 3);
  Dirs[0] := ExpandConstant('{app}\data');
  Dirs[1] := ExpandConstant('{app}\backups');
  Dirs[2] := ExpandConstant('{app}\logs');
  for I := 0 to 2 do
    if DirExists(Dirs[I]) then
      if not DelTree(Dirs[I], True, True, True) then
        Log('删不掉：' + Dirs[I] + '（文件可能正被占用）');
end;
{ 装完之后打一句现场信息，出问题时《安装说明.txt》里说"把这一段发给运维"才有东西可发 }
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    Log('安装目录：' + ExpandConstant('{app}'));
    Log('版本：' + ExpandConstant('{#Version}'));
    // 6.7.3 的 Pascal 没有 BoolToStr，所以这里自己写"是/否"
    if WizardIsTaskSelected('autostart') then
      Log('自启：是')
    else
      Log('自启：否（安装后可以在托盘上勾，或管理员跑 scripts\install-autostart.ps1）');
    if WizardIsTaskSelected('firewall') then
      Log('防火墙放行：是')
    else
      Log('防火墙放行：否（别的电脑打不开时，管理员跑一次 scripts\open-firewall.ps1）');
  end;
end;
