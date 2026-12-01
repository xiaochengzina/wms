; WMS 安装程序 —— Inno Setup 6 脚本
;
; 编译由 scripts/package-installer.mjs 做（`npm run release` 里自动跑），不要手工调 ISCC：
; 源目录必须是**整包那一份暂存目录**（release/wms-<版本>-green），和绿色包同源
; （薄升级包已于 2026-12-01 移除，当时也是同一份 staging）。
; 另起一份文件清单就会漂，这是本仓库一再犯过的错（《安装说明.txt》里那个指向 tsx 的 .bat 就是它）。
;
; 为什么要有这个安装程序：最终用户是不懂技术的人。旧形态是"解压 + 读《安装说明.txt》+
; 右键管理员跑 open-firewall.ps1 + 记住别放网盘目录"，那全是服务端形态漏给使用者的动作。
; 验收口径：双击 Setup.exe → 下一步 ×3 → 完成，之后浏览器能打开，重启电脑还能用。
;
; 三条硬边界（这个文件里最要紧的东西，改动前先读懂）：
;   1. **绝不动 data\**：内容来自"整包去掉 data/backups/logs"的硬链镜像（package-installer.mjs 准备），
;      递归复制时不使用 Excludes；库文件单独一行带 onlyifdoesntexist + uninsneveruninstall。
;      覆盖安装因此保留现场数据，卸载默认也保留（要删必须显式确认）。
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
; 刻意**不用 AppMutex**（实测原因）：Inno 的 mutex 检测发生在 PrepareToInstall 之前，
; 也就是说它会先要求"关掉正在运行的托盘"，而托盘被那样关掉时**不会停服务**（它没有
; FormClosing 处理，只有右键「退出（停止服务）」那条路径会停）。于是顺序变成
; "托盘关了 → 服务还活着 → 开始换文件"，而服务正占着 node_modules\.prisma\client\
; query_engine-*.dll.node —— 那正是本次要替换的文件，落回运维手册 1.5 那个坑。
; 改成自己控制顺序：先优雅停服（stop-server.mjs），再结束本目录的托盘进程，最后才换文件。
CloseApplications=no
; 万一还是没停干净，宁可让安装**报错停下**，也不要 Windows 排一次"重启后再替换"：
; 那种半装状态在下次开机前完全看不出，而现场已经是一个新版的目录配旧版的进程
RestartIfNeededByRun=no

[Languages]
; 向导内置那些页面（欢迎、选目录、正在安装、完成、卸载）以前全是英文 —— 只有我们自己
; 写的任务名与说明是中文，两种语言混在一屏里。
; 简体中文是 Inno Setup 6.5.0+ 的**官方**翻译，但这台打包机上的 Inno 6.7.3 的
; Languages\ 目录里还没有它，所以把文件收进仓库、和 .iss 一起编译。
; 取处：github.com/jrsoftware/issrc 的 Files/Languages/ChineseSimplified.isl
; （提交 dfb8c9d，sha256 e0b0b350e2245f3c5e65586dfe43d574f6e7f06f2261149aba284954b3fc9a8d，
; 两条独立下载通道逐字节一致）。以后 Inno 升级若报"缺某条消息"，就去那份文件里补对应键。
; **刻意不加 BOM**：官方随包的 .isl（如 Japanese.isl）本身就是无 BOM 的 UTF-8，
; Inno 6 按 UTF-8 读语言文件；BOM 只是 .iss 的硬要求（那条断言在 package-installer.mjs 里）。
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[Tasks]
; 两个都默认勾上：办公室那台机器要"重启后还在"，也要"别的电脑能打开"。
; 注意 [Tasks] **没有** `checked` 这个 flag（Inno 6.7.3 会直接报"unknown flag"）——
; 默认就是勾上的，要默认不勾才写 `unchecked`。卸载那一步的删数据确认在 [Code] 里
; （Inno 的卸载向导没有任务勾选页，只能是一个确认框）。
; 「在桌面创建图标」那一档已删（2026-12-01）：这台机器的主人是双击 WMS-Tray.exe 或点
; 开始菜单那四项，桌面上多一个 .url 反而没人用；开始菜单的快捷方式照旧建。
Name: "autostart"; Description: "开机自动启动（登录后右下角出现托盘图标，不用再点一次授权）"; GroupDescription: "启动方式："
Name: "firewall"; Description: "允许局域网其它电脑访问（放行防火墙 TCP 80 / 443）"; GroupDescription: "网络："

[Files]
; SrcDir 是 package-installer.mjs 准备的**硬链镜像**：整包暂存目录去掉 data/backups/logs 之后的
; 一份同内容目录树（几秒建完，几乎不占额外磁盘）。
;
; 这里**刻意不用 Excludes**。实测 `Excludes: "data\*"` 匹配的不是"根目录那份 data"，
; 而是**任何一层叫 data 的目录** —— 于是 node_modules\caniuse-lite\data\*.json 这类
; 依赖自带的 data 目录会被整片排掉（这次真机自检抓到的是静默少 845 个文件），
; 而少文件的包在装机现场表现为"某个模块找不到"。语义拿不准的东西不放在关键路径上。
Source: "{#SrcDir}\*"; DestDir: "{app}"; \
  Flags: recursesubdirs createallsubdirs ignoreversion
; 内置库只在"这台机器还没有库"时才放（第一次安装），而且 **uninsneveruninstall**：
; 不加这个 flag 的话，卸载会把这份 .db 当成"自己装的文件"删掉 —— 而客户可能就在用它，
; 覆盖安装后它是唯一的数据文件。真机自检第一次跑就抓到了这条（哨兵文件留着、库没了）。
; 源改成模板（2026-12-01）：整包暂存目录里已经不再有 data\wms.db 了 —— 那个文件在包里的时候，
; 用户照《安装说明》"解压覆盖"字面做就会把现场库换成空库（Linux 实测到的静默丢数据），
; 而绿色包没有 Inno 的 onlyifdoesntexist 可依靠。所以包里只留模板，装机时由模板落成正式库。
Source: "{#DbDir}\wms-template.db"; DestName: "wms.db"; DestDir: "{app}\data"; \
  Flags: onlyifdoesntexist uninsneveruninstall
; 模板库给「重置数据」用，可以安全覆盖、也可以随卸载一起走
Source: "{#DbDir}\wms-template.db"; DestDir: "{app}\data"; Flags: ignoreversion

[Dirs]
; 管理员装出来的目录，Users 组未必有写权限；症状是"装完能打开页面，一入库就 500"。
; 这里声明式地给上写权限（Inno 内部就是 icacls），三个目录都要：服务写 data，
; 备份写 backups，托盘写 logs。
Name: "{app}\data"; Permissions: users-modify
Name: "{app}\backups"; Permissions: users-modify
Name: "{app}\logs"; Permissions: users-modify

[INI]
; 「打开系统」是一个 .url（Internet 快捷方式），不是 .lnk：
; 它直接指向本机地址，双击就是浏览器打开系统，不需要托盘在跑。
; 地址里的端口从装好的 .env 读，默认 80（80 时不显示端口，链接更干净）
; 只放开始菜单：桌面那一档连同 [Tasks] 里的 desktopicon 一起删了（见那边的注释）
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
Filename: "{app}\WMS-Tray.exe"; WorkingDir: "{app}"; Description: "立即启动服务"; \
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

{ PowerShell 单引号字符串：内部单引号写两个（与 src/shared/autostart.ts 同规则 ——
  写错的话含空格的路径会被拆成两个参数）。
  两个 Inno Pascal 的坑都在这儿：StringChange 是"就地改、返回替换次数"，
  不能写成 `Result := '''' + StringChange(...) + ''''`；而且函数必须**先定义后使用**，
  所以它排在用它的过程前面。 }
function PSQuote(S: String): String;
begin
  StringChange(S, '''', '''''');
  Result := '''' + S + '''';
end;

{ 换文件之前必须让服务与托盘都松手，顺序不能反：
  1) 先跑 scripts\stop-server.mjs —— 它会打 /api/system/shutdown 让服务自己做 WAL 检查点落盘，
     实在不退才 taskkill。库没落盘就换文件，比换不动更糟。
  2) 再结束**本安装目录下**那个 WMS-Tray.exe（按 ExecutablePath 精确匹配，
     不误伤另一份副本的托盘 —— 本机历史上就有把绿色版解压到别处试跑的情况）。
  服务本来就没在跑时第 1 步只是打印一句"没有发现正在运行的服务"，退出码 0。 }
procedure StopServiceBeforeSwap(const Where: String);
var
  ResultCode: Integer;
  NodeExe, Script, Ps: String;
begin
  NodeExe := ExpandConstant('{app}\runtime\node.exe');
  Script := ExpandConstant('{app}\scripts\stop-server.mjs');
  if (not FileExists(NodeExe)) or (not FileExists(Script)) then
  begin
    Log(Where + '：没找到本机停止脚本（首次安装？），跳过');
    Exit;
  end;
  if not Exec(NodeExe, '"' + Script + '"', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Log(Where + '：停止脚本没能跑起来（退出码 ' + IntToStr(ResultCode) + '）');
  Ps := '$me=' + PSQuote(ExpandConstant('{app}\WMS-Tray.exe')) + '; ' +
        'Get-Process WMS-Tray -ErrorAction SilentlyContinue | ' +
        'Where-Object { $_.Path -eq $me } | Stop-Process -Force; ''KILLED''';
  if not Exec('powershell.exe', '-NoProfile -NonInteractive -Command ' + PSQuote(Ps), '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Log(Where + '：结束托盘进程这一步没跑成（退出码 ' + IntToStr(ResultCode) + '）');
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
  if UninstallSilent then
    begin
      { 静默卸载（脚本、运维批量清理、自检工装）一律**保留数据**。
        MsgBox 在静默模式下照样会弹出来等人点 —— 没人点就永远卡在那儿，
        而卡住的卸载看起来像"卸载程序坏了"。所以这里不问，直接选最保守的那一支。
        函数名必须用 UninstallSilent：`WizardSilent` 在安装期能用，但在卸载代码里调用会
        直接抛 "Internal error: Cannot call WizardSilent function during Uninstall"，
        整个卸载 fatal（实测撞过，见 CHANGELOG）。卸载期没有 IsUninstallSilent / SetupSilent
        这些名字，只有这一个。 }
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
