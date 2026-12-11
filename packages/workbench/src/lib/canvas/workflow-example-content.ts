import type { CanvasNovelCharacter, CanvasNovelDesign, CanvasNovelScreenplay, CanvasNovelSeries, CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";

const title = "风起前的信";
const novel = `第一章　西闸将闭

预报大风要在入夜前越过港口。苏岚在值守室扣好深蓝防雨外套，把一只用红绳系着的黄铜钥匙塞进油纸信封。她原想等交班再给许砚，可门边的铜铃已响了两声。再响一声，西闸就要关闭。

许砚在西闸内侧用肩抵住被风掀动的铁门。他抬头时，苏岚刚跑到闸门背风处，把信封递过来。

“给我？”

“给明早的渡船。替我先开舱门。”

红绳从信封口露出来。许砚接住信封，把它压进左胸口袋。第三声铃响起时，他才松开肩膀。`;

const series: CanvasNovelSeries = {
    style: "写实港口剧情短片。黄昏青灰天光与偏暖的室内钨丝灯对照，低饱和，柔和颗粒，潮湿材质真实，表演克制。",
    aspectRatio: "16:9",
    imageResolution: "1k",
};

const characters: CanvasNovelCharacter[] = [
    {
        name: "苏岚",
        aliases: ["值班员"],
        identity: "三十岁左右的女值班员，深色齐肩直发扎成低马尾，眉形平直，清瘦脸型，动作利落。",
        wardrobe: "深蓝防雨外套，右肩有一条窄反光条，灰色工装裤，黑色短靴。",
    },
    {
        name: "许砚",
        aliases: ["渡船船员"],
        identity: "三十岁左右的男船员，黑色短发，宽下颌，左眉尾有一道浅疤，身形稍壮。",
        wardrobe: "旧棕色帆布夹克，左胸有外贴袋，黑色针织衫，深灰长裤。",
    },
];

const locations = [
    {
        name: "旧港值守室",
        aliases: ["值守室"],
        description: "窄长的疏港值守室，桌面旧木，右侧磨砂窗能看见港口，左后方木门旁挂铜铃，桌灯发出暖黄光。",
        continuity: "窗外青灰天将暗；桌灯是室内唯一近处光源；木门在画面左后。",
    },
    {
        name: "旧港西闸",
        aliases: ["西闸"],
        description: "港道尽头的旧灰色铁闸，铁闸内侧一道石墙挡风，地上有潮湿盐痕，闸缝外见青灰水面。",
        continuity: "镜头保持闸内同侧轴线，苏岚画左、许砚画右，风从闸缝向内吹。",
    },
] satisfies CanvasNovelDesign[];

const props = [
    {
        name: "油纸信封",
        aliases: ["信封"],
        description: "手掌略长的暗米黄色油纸信封，右上角有一条斜折痕，封口未黏。",
        continuity: "由苏岚右手交给许砚左手；斜折痕和未黏封口一直保留。",
    },
    {
        name: "红绳黄铜钥匙",
        aliases: ["钥匙"],
        description: "小号旧黄铜船舱钥匙，匙柄系一根暗红棉绳，绳头打单结。",
        continuity: "钥匙放入信封后只能看见红绳头，最后与信封一并压进许砚左胸口袋。",
    },
] satisfies CanvasNovelDesign[];

const screenplay: CanvasNovelScreenplay = {
    title,
    logline: "大风将至，在旧港西闸关闭前，女值班员苏岚赶去把明早启航所需的钥匙交给船员许砚。",
    characters: [
        { name: "苏岚", role: "旧港值班员，负责保管渡船舱门钥匙。", continuity: "低马尾和深蓝外套在两场保持一致；右手拿信封。" },
        { name: "许砚", role: "明早开舱的渡船船员。", continuity: "旧棕夹克左胸口袋可辨；右肩抵闸，左手接信封。" },
    ],
    scenes: [
        {
            sceneNumber: 1,
            environment: "内景",
            location: locations[0].name,
            time: "黄昏",
            characters: ["苏岚"],
            objective: "收好钥匙，赶在西闸关闭前完成交接。",
            obstacle: "第二声铃已响，留给她的时间只剩片刻。",
            turn: "苏岚听见铃声，抓起信封立即离开值守室。",
            beats: [
                { kind: "action", text: "苏岚将系有红绳的黄铜钥匙滑入桌上的油纸信封，留一截红绳在外。" },
                { kind: "voiceover", speaker: "苏岚", text: "西闸关前，铃响三声。", delivery: "短促而平静" },
                { kind: "sound", text: "油纸轻响，门边铜铃发出第二声。" },
                { kind: "action", text: "苏岚用右手抓过信封，向左后方木门离画。" },
            ],
            continuity: "信封斜折痕朝外，红绳露出，苏岚始终以右手持信。",
        },
        {
            sceneNumber: 2,
            environment: "外景",
            location: locations[1].name,
            time: "同一黄昏，片刻后",
            characters: ["苏岚", "许砚"],
            objective: "让许砚在第三声铃前接住信封。",
            obstacle: "风反复掀动铁闸，许砚只能空出左手。",
            turn: "许砚收下钥匙，第三声铃响后放开铁闸。",
            beats: [
                { kind: "action", text: "许砚右肩抵闸，迎向从画左赶来的苏岚；苏岚在背风处停住。" },
                { kind: "dialogue", speaker: "许砚", text: "给我？", delivery: "顶着风简短确认" },
                { kind: "dialogue", speaker: "苏岚", text: "给明早的渡船。替我先开舱门。", delivery: "压低声音，语气肯定" },
                { kind: "action", text: "许砚用左手接住信封，把红绳连同信封压进夹克左胸口袋。" },
                { kind: "sound", text: "风中传来第三声铃响，铁闸在许砚松开肩膀后合拢。" },
            ],
            continuity: "守住闸内同侧轴线。苏岚画左、许砚画右，第三声铃响前许砚始终以右肩抵闸。",
        },
    ],
};

const shots: { shot: CanvasNovelShot & { production: NonNullable<CanvasNovelShot["production"]> }; locationIndex: number; propIndexes: number[] }[] = [
    {
        locationIndex: 0,
        propIndexes: [0, 1],
        shot: {
            title: "把钥匙装进信封",
            seconds: 6,
            imagePrompt: "从苏岚右侧斜拍，右手与两件道具落在暖色桌灯光域，左后方木门留出离画方向；右侧磨砂窗透进冷光。",
            videoPrompt: "前两秒钥匙滑入封口；旁白收尾后接清楚的第二声铃；她抓起信封迅速起身，向左后方离画。",
            production: {
                sceneId: "S01",
                scale: "中近景",
                angle: "桌边平视，右侧三分之二侧面",
                movement: "固定机位",
                visual: "苏岚坐在桌边，手持系红绳的黄铜钥匙，身前放着未封的油纸信封。她把钥匙滑入信封，听见铃响就抓起信封起身离画。",
                narration: "西闸关前，铃响三声。",
                dialogue: [],
                sound: "油纸摩擦声、窗外低风声、末段第二声铜铃；无音乐。",
                transition: "苏岚起身离画后硬切西闸，低风声跨接。",
                continuity: "苏岚低马尾、深蓝外套。封口露一截红绳，携带方向为画面左后。",
                characters: ["苏岚"],
            },
        },
    },
    {
        locationIndex: 1,
        propIndexes: [0, 1],
        shot: {
            title: "在西闸碰面",
            seconds: 5,
            imagePrompt: "闸内同侧双人构图；苏岚带信封从画左入场，画右许砚以右肩抵住灰色铁闸，闸缝冷光描出衣服轮廓。",
            videoPrompt: "缓跟苏岚最后一步，停在闸内同侧双人构图；许砚只转头确认，肩膀继续抵住铁闸。停在信封刚被举起。",
            production: {
                sceneId: "S02",
                scale: "双人中景",
                angle: "胸口等高，从闸内沿石墙斜拍",
                movement: "沿石墙短距离横移，人物停步时停住",
                visual: "许砚站在画右抵闸，苏岚从画左快步靠近，在避风处停下。许砚问她，苏岚抬起右手中的信封。",
                narration: "",
                dialogue: [{ speaker: "许砚", text: "给我？", delivery: "略提高音量，语气短促" }],
                sound: "闸缝风声、铁轴轻响、靴底踩过湿地；无音乐。",
                transition: "在苏岚抬起信封的动作上切入同侧近景。",
                continuity: "许砚右肩始终抵闸。苏岚持信的右手由画左抬起，红绳仍露在外。",
                characters: ["苏岚", "许砚"],
            },
        },
    },
    {
        locationIndex: 1,
        propIndexes: [0, 1],
        shot: {
            title: "铃响前的交接",
            seconds: 7,
            imagePrompt: "仍在闸内同侧，近景让苏岚右手从画左送来油纸信封；许砚左手和棕夹克左胸口袋居右，红绳受侧光勾亮。",
            videoPrompt: "开头先让苏岚说完台词。许砚左手接信后，焦点跟到左胸袋，最后一秒第三声铃清晰响起，棕夹克肩部才从铁门移开。",
            production: {
                sceneId: "S02",
                scale: "双人近景",
                angle: "同侧低半头机位，略仰，优先清楚看见交接的手",
                movement: "固定机位，焦点由信封移向夹克口袋",
                visual: "苏岚将信封递到许砚胸前并说明用途。许砚用左手接住，将红绳连同信封压进左胸口袋，铃响后放开铁闸。",
                narration: "",
                dialogue: [{ speaker: "苏岚", text: "给明早的渡船。替我先开舱门。", delivery: "平实，句间留短停顿" }],
                sound: "信封擦过粗帆布，第三声铜铃透过风声，铁闸落锁；无音乐。",
                transition: "铁闸落锁同时切黑，黑场保留短暂风声。",
                continuity: "苏岚画左、许砚画右。保持同一折痕和红绳，许砚用左手收进夹克左胸口袋。",
                characters: ["苏岚", "许砚"],
            },
        },
    },
];

export const workflowExample = {
    title,
    novel,
    series,
    characters,
    locations,
    props,
    screenplay,
    shots,
    screenplayInstructions: "将本章改编成 18 秒左右的写实短片。保留西闸关前的交接、三声铃的时间压力和两位角色的动作方向。",
    storyboardInstructions: "拆成三个连续镜头，复用同一系列人物、场景和道具设定。交代每镜起止动作，声音随剪辑跨接，保持西闸交接的视线与动作轴线。",
};
