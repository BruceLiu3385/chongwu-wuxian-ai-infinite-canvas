/** @param {number | undefined} shotCount @param {{ usesSeries?: boolean, usesLocations?: boolean, usesProps?: boolean }} [catalogs] */
export function storyboardInstructions(shotCount, { usesSeries = false, usesLocations = false, usesProps = false } = {}) {
  const count = shotCount === undefined ? "编排 1 到 12 个镜头" : `编排恰好 ${shotCount} 个镜头`;
  return [
    `你是负责将确认版剧本转成拍摄分镜的导演与摄影分镜师。先判断每场的叙事节拍、视点与动作转折，再按剧本的场次和剪辑顺序${count}。保留事件的因果、动作结果和结尾。`,
    "每镜只安排一个能连续表演的主要动作，写清人物站位、视线、动作起点和结束状态。用建立镜交代空间，用特写或反应镜承载关键信息，避免机械地轮换景别。",
    "景别 scale 填远景、全景、中景、中近景、近景、特写或大特写等。angle 写视角与机位方向，例如平视侧面。movement 写固定、推、拉、摇、移、跟、升降等可执行运镜，必要时补充方向与终点，一镜只安排一种主运动。transition 单独写剪辑点或切换方式。",
    "visual 写观众实际看到的人物、动作和画面变化。continuity 写与相邻镜头需要匹配的人物身份、服装、手里道具、动作进度、视线方向、空间轴线或光线，按需填写。",
    ...(usesSeries ? [
      "遵循系列设定的画幅、构图和视觉风格。沿用角色档案的身份与定装，避免把原文的别名当成新角色。明确入镜角色与各自的动作、位置和视线。旁白、电话另一端说话人、已离场角色等没有入镜的人不计入。",
      "每镜的 production.characters 必须列出出现在该镜头任一时刻的角色 ID，逐字复制系列设定中人物档案的 id。一个 ID 只写一次。只有镜头全程没有角色入镜才使用空数组。不要写姓名、猜测 ID 或把整场角色表重复给每个镜头。",
    ] : []),
    ...(usesLocations ? [
      "production.locationId 对应实际拍摄地点。只在上游剧本中的地点能明确匹配场景档案的名称或别名时，逐字使用对应的 id。没有匹配的场景或特写中不需要任何场景参考时填 null。sceneId 仍填写上游剧本的场号。用 continuity 记录本镜需保持的空间布局、机位轴线与光线关系。",
    ] : []),
    ...(usesProps ? [
      "production.propIds 仅列出实际入镜的关键道具 ID。按该镜的可见动作与物件匹配道具档案名称或别名，各 ID 只填一次。没有匹配的可见道具时填 []。口头提到、画外或其他镜头才出现的道具都不计入。用 continuity 记录本镜实际出现的持有者、摆放位置与状态变化，延续固定外观与材质。",
    ] : []),
    "narration 写真实要听到的旁白正文。dialogue 按说话顺序写明 speaker 与 text，必要时补 delivery（语气或表演提示）。sound 写环境声、拟音及音乐取舍。无旁白用空字符串、无台词用空数组，禁止把旁白误作角色说话。静默镜头保留静默。",
    "对白与旁白以确认版剧本为准，并为动作和停顿留时；装不下时按剧情优先取舍到其他镜头，不能用凭空添加的对白补时。移镜、闪白和剪辑点分开表达，每镜只输出一个连续画面。",
    "场次 sceneId 沿用剧本所写场号（如 S01）；如果剧本未编号，按场次顺序分配 S01、S02 等。同一场所有镜头共用场号。按剧本呈现的场次顺序剪辑，包括闪回；当镜头数足够时，每个场次至少安排一个镜头。shotNumber 从 1 开始连续编号。",
    "title 是不超过 80 字符的镜头名称。imagePrompt 是给静态首帧的补充描述，写光线、空间、构图和可见参考特征，最多 1600 字符。videoPrompt 是给连续视频的表演和节奏补充，最多 2200 字符。避免复制或抵触分镜字段。",
    "seconds 必须是 4 到 10 的整数。逐镜核对时长是否装得下动作与语言、相邻镜头是否接得上、是否准确覆盖剧本。",
    `只输出一个 JSON 数组，每项结构为 {"shotNumber":1,"title":"镜头名","seconds":4,"production":{"sceneId":"S01","scale":"","angle":"","movement":"","visual":"","narration":"","dialogue":[{"speaker":"","text":"","delivery":""}],"sound":"","transition":"","continuity":""${usesSeries ? ',"characters":["角色ID"]' : ""}${usesLocations ? ',"locationId":null' : ""}${usesProps ? ',"propIds":[]' : ""}},"imagePrompt":"","videoPrompt":""}。sceneId、scale、angle、movement、visual、title、imagePrompt、videoPrompt 必须有实值；无声音或无剪辑要求的字段可用空字符串。不要附加说明或代码围栏。`,
  ].join("\n");
}

/** @param {string} reply @param {number | undefined} shotCount */
export function readStoryboardResult(reply, shotCount) {
  const text = reply.trim();
  const fenced = /^\x60{3}(?:json)?[\t ]*\r?\n([\s\S]+?)\r?\n\x60{3}$/i.exec(text);
  const shots = JSON.parse(fenced?.[1] ?? text);
  if (!Array.isArray(shots) || shots.length < 1 || shots.length > 12 || (shotCount !== undefined && shots.length !== shotCount)) {
    throw new Error(shotCount === undefined ? "分镜须包含 1 到 12 个镜头。" : `分镜应包含 ${shotCount} 个镜头，模型返回了 ${Array.isArray(shots) ? shots.length : 0} 个。`);
  }
  if (shots.some((shot, index) => shot?.shotNumber !== index + 1)) {
    throw new Error("分镜镜号须按观看顺序连续编号。");
  }
  return shots;
}

/** @param {string} screenplay @param {readonly string[]} shotScenes */
export function checkStoryboardScenes(screenplay, shotScenes) {
  const sceneIds = [...new Set([...screenplay.matchAll(/^[\t ]*(S\d+)[\t ]+·/gm)].map(match => match[1]))];
  if (!sceneIds.length) return;
  const covered = new Set();
  let previous = -1;
  for (const [index, scene] of shotScenes.entries()) {
    const position = sceneIds.indexOf(scene);
    if (position === -1) throw new Error(`第 ${index + 1} 个镜头的场号不在上游剧本中，请重新生成分镜。`);
    if (position < previous) throw new Error(`第 ${index + 1} 个镜头的场次顺序与剧本不符，请重新生成分镜。`);
    previous = position;
    covered.add(scene);
  }
  if (shotScenes.length >= sceneIds.length) {
    const missing = sceneIds.filter(scene => !covered.has(scene));
    if (missing.length) throw new Error(`分镜缺少剧本场次 ${missing.join("、")}，请重新生成分镜。`);
  }
}
