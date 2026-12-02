/**
 * LZ Manager - 官方认证国服统一角色标准数据库 (Canonical Official Character Database)
 * 严格以国服官方角色名称为准 (CN Server Official Names)
 * 所有别名 (Alias) / 翻译变体均经由 normalizeCharacterName 规范化归一，杜绝一切重复条目与重复文件夹。
 */

const CHARACTERS_BY_GAME = {
  "8552": [
    {
      "id": "all",
      "name": "全部角色",
      "enName": "All Characters",
      "gbCatId": null,
      "pinyin": "qbjs"
    },
    {
      "id": "lumine",
      "name": "女主",
      "enName": "Lumine",
      "gbCatId": 19763,
      "pinyin": "y"
    },
    {
      "id": "raiden",
      "name": "雷电将军",
      "enName": "Raiden Shogun",
      "gbCatId": 19498,
      "pinyin": "ldjj"
    },
    {
      "id": "furina",
      "name": "芙宁娜",
      "enName": "Furina",
      "gbCatId": 25471,
      "pinyin": "fnn"
    },
    {
      "id": "hutao",
      "name": "胡桃",
      "enName": "Hu Tao",
      "gbCatId": 19485,
      "pinyin": "ht"
    },
    {
      "id": "arlecchino",
      "name": "阿蕾奇诺",
      "enName": "Arlecchino",
      "gbCatId": 28961,
      "pinyin": "alqn"
    },
    {
      "id": "yaemiko",
      "name": "八重神子",
      "enName": "Yae Miko",
      "gbCatId": 19515,
      "pinyin": "bcsz"
    },
    {
      "id": "ganyu",
      "name": "甘雨",
      "enName": "Ganyu",
      "gbCatId": 19483,
      "pinyin": "gy"
    },
    {
      "id": "yelan",
      "name": "夜兰",
      "enName": "Yelan",
      "gbCatId": 19517,
      "pinyin": "yl"
    },
    {
      "id": "ayaka",
      "name": "神里绫华",
      "enName": "Kamisato Ayaka",
      "gbCatId": 19488,
      "pinyin": "slly"
    },
    {
      "id": "aether",
      "name": "男主",
      "enName": "Aether",
      "gbCatId": 19510,
      "pinyin": "k"
    },
    {
      "id": "mavuika",
      "name": "玛薇卡",
      "enName": "Mavuika",
      "gbCatId": 31621,
      "pinyin": "mwk"
    },
    {
      "id": "navia",
      "name": "娜维娅",
      "enName": "Navia",
      "gbCatId": 26790,
      "pinyin": "nwy"
    },
    {
      "id": "keqing",
      "name": "刻晴",
      "enName": "Keqing",
      "gbCatId": 19490,
      "pinyin": "kq"
    },
    {
      "id": "jean",
      "name": "琴",
      "enName": "Jean",
      "gbCatId": 19465,
      "pinyin": "q"
    },
    {
      "id": "shenhe",
      "name": "申鹤",
      "enName": "Shenhe",
      "gbCatId": 19503,
      "pinyin": "sh"
    },
    {
      "id": "nilou",
      "name": "妮露",
      "enName": "Nilou",
      "gbCatId": 19495,
      "pinyin": "nl"
    },
    {
      "id": "eula",
      "name": "优菈",
      "enName": "Eula",
      "gbCatId": 19481,
      "pinyin": "yl"
    },
    {
      "id": "kokomi",
      "name": "珊瑚宫心海",
      "enName": "Sangonomiya Kokomi",
      "gbCatId": 19501,
      "pinyin": "shgxh"
    },
    {
      "id": "nahida",
      "name": "纳西妲",
      "enName": "Nahida",
      "gbCatId": 20058,
      "pinyin": "nxd"
    },
    {
      "id": "clorinde",
      "name": "克洛琳德",
      "enName": "Clorinde",
      "gbCatId": 29719,
      "pinyin": "klld"
    },
    {
      "id": "citlali",
      "name": "茜特菈莉",
      "enName": "Citlali",
      "gbCatId": 32438,
      "pinyin": "xtll"
    },
    {
      "id": "mona",
      "name": "莫娜",
      "enName": "Mona",
      "gbCatId": 18959,
      "pinyin": "mn"
    },
    {
      "id": "yoimiya",
      "name": "宵宫",
      "enName": "Yoimiya",
      "gbCatId": 19518,
      "pinyin": "xg"
    },
    {
      "id": "barbara",
      "name": "芭芭拉",
      "enName": "Barbara",
      "gbCatId": 19472,
      "pinyin": "bbl"
    },
    {
      "id": "xilonen",
      "name": "希诺宁",
      "enName": "Xilonen",
      "gbCatId": 32435,
      "pinyin": "xnn"
    },
    {
      "id": "mualani",
      "name": "玛拉妮",
      "enName": "Mualani",
      "gbCatId": 31500,
      "pinyin": "mln"
    },
    {
      "id": "noelle",
      "name": "诺艾尔",
      "enName": "Noelle",
      "gbCatId": 19466,
      "pinyin": "nae"
    },
    {
      "id": "fischl",
      "name": "菲谢尔",
      "enName": "Fischl",
      "gbCatId": 19482,
      "pinyin": "fxe"
    },
    {
      "id": "xianyun",
      "name": "闲云",
      "enName": "Xianyun",
      "gbCatId": 27548,
      "pinyin": "xy"
    },
    {
      "id": "sucrose",
      "name": "砂糖",
      "enName": "Sucrose",
      "gbCatId": 19506,
      "pinyin": "st"
    },
    {
      "id": "dehya",
      "name": "迪希雅",
      "enName": "Dehya",
      "gbCatId": 21555,
      "pinyin": "dxy"
    },
    {
      "id": "lynette",
      "name": "琳妮特",
      "enName": "Lynette",
      "gbCatId": 24624,
      "pinyin": "lnt"
    },
    {
      "id": "columbina",
      "name": "哥伦比娅 (少女)",
      "enName": "Columbina",
      "gbCatId": 42455,
      "pinyin": "glby"
    },
    {
      "id": "zhongli",
      "name": "钟离",
      "enName": "Zhongli",
      "gbCatId": 18989,
      "pinyin": "zl"
    },
    {
      "id": "kirara",
      "name": "绮良良",
      "enName": "Kirara",
      "gbCatId": 22960,
      "pinyin": "qll"
    },
    {
      "id": "wanderer",
      "name": "流浪者 (散兵)",
      "enName": "Wanderer",
      "gbCatId": 20311,
      "pinyin": "llz"
    },
    {
      "id": "diluc",
      "name": "迪卢克",
      "enName": "Diluc",
      "gbCatId": 19478,
      "pinyin": "dlk"
    },
    {
      "id": "rosaria",
      "name": "罗莎莉亚",
      "enName": "Rosaria",
      "gbCatId": 19500,
      "pinyin": "lsly"
    },
    {
      "id": "beidou",
      "name": "北斗",
      "enName": "Beidou",
      "gbCatId": 19473,
      "pinyin": "bd"
    },
    {
      "id": "neuvillette",
      "name": "那维莱特",
      "enName": "Neuvillette",
      "gbCatId": 25403,
      "pinyin": "nwlt"
    },
    {
      "id": "xiangling",
      "name": "香菱",
      "enName": "Xiangling",
      "gbCatId": 19511,
      "pinyin": "xl"
    },
    {
      "id": "bennett",
      "name": "班尼特",
      "enName": "Bennett",
      "gbCatId": 19474,
      "pinyin": "bnt"
    },
    {
      "id": "lisa",
      "name": "丽莎",
      "enName": "Lisa",
      "gbCatId": 19494,
      "pinyin": "ls"
    },
    {
      "id": "wriothesley",
      "name": "莱欧斯利",
      "enName": "Wriothesley",
      "gbCatId": 25512,
      "pinyin": "losl"
    },
    {
      "id": "shinobu",
      "name": "久岐忍",
      "enName": "Kuki Shinobu",
      "gbCatId": 19493,
      "pinyin": "jqr"
    },
    {
      "id": "kazuha",
      "name": "枫原万叶",
      "enName": "Kaedehara Kazuha",
      "gbCatId": 19486,
      "pinyin": "fywy"
    },
    {
      "id": "childe",
      "name": "达达利亚 (公子)",
      "enName": "Tartaglia",
      "gbCatId": 19507,
      "pinyin": "ddly"
    },
    {
      "id": "paimon",
      "name": "派蒙",
      "enName": "Paimon",
      "gbCatId": 20975,
      "pinyin": "pm"
    },
    {
      "id": "collei",
      "name": "柯莱",
      "enName": "Collei",
      "gbCatId": 19141,
      "pinyin": "kl"
    },
    {
      "id": "amber",
      "name": "安柏",
      "enName": "Amber",
      "gbCatId": 19470,
      "pinyin": "ab"
    },
    {
      "id": "chiori",
      "name": "千织",
      "enName": "Chiori",
      "gbCatId": 28268,
      "pinyin": "qz"
    },
    {
      "id": "alhaitham",
      "name": "艾尔海森",
      "enName": "Alhaitham",
      "gbCatId": 21708,
      "pinyin": "aehs"
    },
    {
      "id": "yanfei",
      "name": "烟绯",
      "enName": "Yanfei",
      "gbCatId": 19516,
      "pinyin": "yf"
    },
    {
      "id": "layla",
      "name": "莱依拉",
      "enName": "Layla",
      "gbCatId": 20057,
      "pinyin": "lyl"
    },
    {
      "id": "chasca",
      "name": "恰斯卡",
      "enName": "Chasca",
      "gbCatId": 33346,
      "pinyin": "qsk"
    },
    {
      "id": "charlotte",
      "name": "夏洛蒂",
      "enName": "Charlotte",
      "gbCatId": 23440,
      "pinyin": "xld"
    },
    {
      "id": "skirk",
      "name": "丝柯克",
      "enName": "Skirk",
      "gbCatId": 37532,
      "pinyin": "skk"
    },
    {
      "id": "venti",
      "name": "温迪",
      "enName": "Venti",
      "gbCatId": 19340,
      "pinyin": "wd"
    },
    {
      "id": "sara",
      "name": "九条裟罗",
      "enName": "Kujou Sara",
      "gbCatId": 19492,
      "pinyin": "jtsl"
    },
    {
      "id": "ningguang",
      "name": "凝光",
      "enName": "Ningguang",
      "gbCatId": 19496,
      "pinyin": "ng"
    },
    {
      "id": "faruzan",
      "name": "珐露珊",
      "enName": "Faruzan",
      "gbCatId": 20310,
      "pinyin": "fls"
    },
    {
      "id": "sandrone",
      "name": "木偶 (桑多涅)",
      "enName": "Sandrone",
      "gbCatId": 47014,
      "pinyin": "mo"
    },
    {
      "id": "yunjin",
      "name": "云堇",
      "enName": "Yun Jin",
      "gbCatId": 19519,
      "pinyin": "yj"
    },
    {
      "id": "xingqiu",
      "name": "行秋",
      "enName": "Xingqiu",
      "gbCatId": 19513,
      "pinyin": "xq"
    },
    {
      "id": "chevreuse",
      "name": "夏沃蕾",
      "enName": "Chevreuse",
      "gbCatId": 27117,
      "pinyin": "xwl"
    },
    {
      "id": "emilie",
      "name": "艾梅莉埃",
      "enName": "Emilie",
      "gbCatId": 31115,
      "pinyin": "amle"
    },
    {
      "id": "albedo",
      "name": "阿贝多",
      "enName": "Albedo",
      "gbCatId": 19467,
      "pinyin": "abd"
    },
    {
      "id": "itto",
      "name": "荒泷一斗",
      "enName": "Arataki Itto",
      "gbCatId": 19471,
      "pinyin": "hlyd"
    },
    {
      "id": "kaeya",
      "name": "凯亚",
      "enName": "Kaeya",
      "gbCatId": 19487,
      "pinyin": "ky"
    },
    {
      "id": "xiao",
      "name": "魈",
      "enName": "Xiao",
      "gbCatId": 19512,
      "pinyin": "x"
    },
    {
      "id": "candace",
      "name": "坎蒂丝",
      "enName": "Candace",
      "gbCatId": 19475,
      "pinyin": "kds"
    },
    {
      "id": "ayato",
      "name": "神里绫人",
      "enName": "Kamisato Ayato",
      "gbCatId": 19489,
      "pinyin": "slly"
    },
    {
      "id": "qiqi",
      "name": "七七",
      "enName": "Qiqi",
      "gbCatId": 19497,
      "pinyin": "qq"
    },
    {
      "id": "tighnari",
      "name": "提纳里",
      "enName": "Tighnari",
      "gbCatId": 19509,
      "pinyin": "tnl"
    },
    {
      "id": "cyno",
      "name": "赛诺",
      "enName": "Cyno",
      "gbCatId": 19477,
      "pinyin": "sn"
    },
    {
      "id": "kinich",
      "name": "基尼奇",
      "enName": "Kinich",
      "gbCatId": 32109,
      "pinyin": "jnq"
    },
    {
      "id": "chongyun",
      "name": "重云",
      "enName": "Chongyun",
      "gbCatId": 19476,
      "pinyin": "cy"
    },
    {
      "id": "heizou",
      "name": "鹿野院平藏",
      "enName": "Shikanoin Heizou",
      "gbCatId": 19504,
      "pinyin": "lyypz"
    },
    {
      "id": "klee",
      "name": "可莉",
      "enName": "Klee",
      "gbCatId": 19491,
      "pinyin": "kl"
    }
  ],
  "10349": [
    {
      "id": "all",
      "name": "全部角色",
      "enName": "All Characters",
      "gbCatId": null,
      "pinyin": "qbjs"
    },
    {
      "id": "kiana",
      "name": "琪亚娜",
      "enName": "Kiana Kaslana",
      "gbCatId": 23622,
      "pinyin": "qyn"
    },
    {
      "id": "mei",
      "name": "雷电芽衣",
      "enName": "Raiden Mei",
      "gbCatId": 23623,
      "pinyin": "ldyy"
    },
    {
      "id": "fuhua",
      "name": "符华",
      "enName": "Fu Hua",
      "gbCatId": 23627,
      "pinyin": "fh"
    },
    {
      "id": "bronya_hi3",
      "name": "布洛妮娅",
      "enName": "Bronya Zaychik",
      "gbCatId": 23624,
      "pinyin": "blny"
    },
    {
      "id": "elysia",
      "name": "爱莉希雅",
      "enName": "Elysia",
      "gbCatId": 23629,
      "pinyin": "alxy"
    },
    {
      "id": "theresa",
      "name": "德丽莎",
      "enName": "Theresa Apocalypse",
      "gbCatId": 23626,
      "pinyin": "dls"
    },
    {
      "id": "senadina",
      "name": "希娜狄雅",
      "enName": "Senadina",
      "gbCatId": 28446,
      "pinyin": "xndy"
    },
    {
      "id": "rita",
      "name": "丽塔",
      "enName": "Rita Rossweisse",
      "gbCatId": 28450,
      "pinyin": "lt"
    },
    {
      "id": "seele_hi3",
      "name": "希儿",
      "enName": "Seele Vollerei",
      "gbCatId": 28451,
      "pinyin": "xe"
    },
    {
      "id": "himeko_hi3",
      "name": "姬子",
      "enName": "Murata Himeko",
      "gbCatId": 23625,
      "pinyin": "jz"
    },
    {
      "id": "sushang_hi3",
      "name": "李素裳",
      "enName": "Li Sushang",
      "gbCatId": 28542,
      "pinyin": "lsc"
    },
    {
      "id": "yaesakura",
      "name": "八重樱",
      "enName": "Yae Sakura",
      "gbCatId": 28550,
      "pinyin": "bcy"
    },
    {
      "id": "durandal",
      "name": "幽兰黛尔",
      "enName": "Durandal",
      "gbCatId": 23636,
      "pinyin": "ylde"
    },
    {
      "id": "mobius",
      "name": "梅比乌斯",
      "enName": "Mobius",
      "gbCatId": 28536,
      "pinyin": "mbws"
    },
    {
      "id": "pardofelis",
      "name": "帕朵菲莉丝",
      "enName": "Pardofelis",
      "gbCatId": 28538,
      "pinyin": "pdfls"
    },
    {
      "id": "kallen",
      "name": "卡莲",
      "enName": "Kallen Kaslana",
      "gbCatId": 28551,
      "pinyin": "kl"
    },
    {
      "id": "aponia",
      "name": "阿波尼亚",
      "enName": "Aponia",
      "gbCatId": 28539,
      "pinyin": "abny"
    },
    {
      "id": "vita",
      "name": "薇塔",
      "enName": "Vita",
      "gbCatId": 45471,
      "pinyin": "wt"
    },
    {
      "id": "thelema",
      "name": "瑟莉姆",
      "enName": "Thelema Nutriscu",
      "gbCatId": 45468,
      "pinyin": "slm"
    },
    {
      "id": "songque",
      "name": "松雀",
      "enName": "Songque",
      "gbCatId": 45470,
      "pinyin": "sq"
    },
    {
      "id": "lantern",
      "name": "灯",
      "enName": "Lantern",
      "gbCatId": 45469,
      "pinyin": "d"
    },
    {
      "id": "sparkle_hi3",
      "name": "花火",
      "enName": "Sparkle",
      "gbCatId": 38632,
      "pinyin": "hh"
    }
  ],
  "18366": [
    {
      "id": "all",
      "name": "全部角色",
      "enName": "All Characters",
      "gbCatId": null,
      "pinyin": "qbjs"
    },
    {
      "id": "stelle",
      "name": "女主",
      "enName": "Stelle",
      "gbCatId": 22826,
      "pinyin": "x"
    },
    {
      "id": "kafka",
      "name": "卡芙卡",
      "enName": "Kafka",
      "gbCatId": 23980,
      "pinyin": "kfk"
    },
    {
      "id": "topaz",
      "name": "托帕&账账",
      "enName": "Topaz",
      "gbCatId": 25643,
      "pinyin": "tp"
    },
    {
      "id": "acheron",
      "name": "黄泉",
      "enName": "Acheron",
      "gbCatId": 28483,
      "pinyin": "hq"
    },
    {
      "id": "march7th",
      "name": "三月七-存护",
      "enName": "March 7th",
      "gbCatId": 22815,
      "pinyin": "syq"
    },
    {
      "id": "ruanmei",
      "name": "阮梅",
      "enName": "Ruan Mei",
      "gbCatId": 26948,
      "pinyin": "rm"
    },
    {
      "id": "firefly",
      "name": "流萤",
      "enName": "Firefly",
      "gbCatId": 29991,
      "pinyin": "ly"
    },
    {
      "id": "robin",
      "name": "知更鸟",
      "enName": "Robin",
      "gbCatId": 29217,
      "pinyin": "zgn"
    },
    {
      "id": "sparkle",
      "name": "花火",
      "enName": "Sparkle",
      "gbCatId": 27701,
      "pinyin": "hh"
    },
    {
      "id": "caelus",
      "name": "男主",
      "enName": "Caelus",
      "gbCatId": 22825,
      "pinyin": "q"
    },
    {
      "id": "jingliu",
      "name": "镜流",
      "enName": "Jingliu",
      "gbCatId": 25644,
      "pinyin": "jl"
    },
    {
      "id": "blackswan",
      "name": "黑天鹅",
      "enName": "Black Swan",
      "gbCatId": 27627,
      "pinyin": "hte"
    },
    {
      "id": "seele",
      "name": "希儿",
      "enName": "Seele",
      "gbCatId": 22820,
      "pinyin": "xe"
    },
    {
      "id": "himeko",
      "name": "姬子",
      "enName": "Himeko",
      "gbCatId": 22812,
      "pinyin": "jz"
    },
    {
      "id": "castorice",
      "name": "遐蝶",
      "enName": "Castorice",
      "gbCatId": 36361,
      "pinyin": "kstls"
    },
    {
      "id": "hyacine",
      "name": "风堇",
      "enName": "Hyacine",
      "gbCatId": 36978,
      "pinyin": "fxz"
    },
    {
      "id": "cyrene",
      "name": "昔涟",
      "enName": "Cyrene",
      "gbCatId": 40903,
      "pinyin": "sr"
    },
    {
      "id": "fuxuan",
      "name": "符玄",
      "enName": "Fu Xuan",
      "gbCatId": 23978,
      "pinyin": "fx"
    },
    {
      "id": "silverwolf",
      "name": "银狼",
      "enName": "Silver Wolf",
      "gbCatId": 23973,
      "pinyin": "yl"
    },
    {
      "id": "theherta",
      "name": "大黑塔",
      "enName": "The Herta",
      "gbCatId": 34587,
      "pinyin": "dht"
    },
    {
      "id": "bronya",
      "name": "布洛妮娅",
      "enName": "Bronya",
      "gbCatId": 22807,
      "pinyin": "blny"
    },
    {
      "id": "phainon",
      "name": "白厄",
      "enName": "Phainon",
      "gbCatId": 37300,
      "pinyin": "fyn"
    },
    {
      "id": "feixiao",
      "name": "飞霄",
      "enName": "Feixiao",
      "gbCatId": 31814,
      "pinyin": "fx"
    },
    {
      "id": "tingyun",
      "name": "停云",
      "enName": "Tingyun",
      "gbCatId": 22823,
      "pinyin": "ty"
    },
    {
      "id": "evernight",
      "name": "长夜月",
      "enName": "Evernight",
      "gbCatId": 39800,
      "pinyin": "yy"
    },
    {
      "id": "qingque",
      "name": "青雀",
      "enName": "Qingque",
      "gbCatId": 22818,
      "pinyin": "qq"
    },
    {
      "id": "aventurine",
      "name": "砂金",
      "enName": "Aventurine",
      "gbCatId": 28489,
      "pinyin": "sj"
    },
    {
      "id": "guinaifen",
      "name": "桂乃芬",
      "enName": "Guinaifen",
      "gbCatId": 25645,
      "pinyin": "gnf"
    },
    {
      "id": "aglaea",
      "name": "阿格莱雅",
      "enName": "Aglaea",
      "gbCatId": 35071,
      "pinyin": "agly"
    },
    {
      "id": "fugue",
      "name": "忘归人",
      "enName": "Fugue",
      "gbCatId": 33640,
      "pinyin": "gw"
    },
    {
      "id": "danheng",
      "name": "丹恒",
      "enName": "Dan Heng",
      "gbCatId": 22809,
      "pinyin": "dh"
    },
    {
      "id": "danhengil",
      "name": "丹恒-饮月",
      "enName": "Dan Heng Imbibitor Lunae",
      "gbCatId": 23979,
      "pinyin": "dhyy"
    },
    {
      "id": "jade",
      "name": "翡翠",
      "enName": "Jade",
      "gbCatId": 30426,
      "pinyin": "fc"
    },
    {
      "id": "sunday",
      "name": "星期日",
      "enName": "Sunday",
      "gbCatId": 33639,
      "pinyin": "xqr"
    },
    {
      "id": "natasha",
      "name": "娜塔莎",
      "enName": "Natasha",
      "gbCatId": 22816,
      "pinyin": "nts"
    },
    {
      "id": "blade",
      "name": "刃",
      "enName": "Blade",
      "gbCatId": 23977,
      "pinyin": "r"
    },
    {
      "id": "lingsha",
      "name": "灵砂",
      "enName": "Lingsha",
      "gbCatId": 32257,
      "pinyin": "ls"
    },
    {
      "id": "xueyi",
      "name": "雪衣",
      "enName": "Xueyi",
      "gbCatId": 26950,
      "pinyin": "xy"
    },
    {
      "id": "asta",
      "name": "艾丝妲",
      "enName": "Asta",
      "gbCatId": 22805,
      "pinyin": "asd"
    },
    {
      "id": "sampo",
      "name": "桑博",
      "enName": "Sampo",
      "gbCatId": 22819,
      "pinyin": "sb"
    },
    {
      "id": "huohuo",
      "name": "藿藿",
      "enName": "Huohuo",
      "gbCatId": 26330,
      "pinyin": "hh"
    },
    {
      "id": "gallagher",
      "name": "加拉赫",
      "enName": "Gallagher",
      "gbCatId": 28490,
      "pinyin": "jlh"
    },
    {
      "id": "clara",
      "name": "克拉拉",
      "enName": "Clara",
      "gbCatId": 22808,
      "pinyin": "kll"
    },
    {
      "id": "sushang",
      "name": "素裳",
      "enName": "Sushang",
      "gbCatId": 22822,
      "pinyin": "sc"
    },
    {
      "id": "jingyuan",
      "name": "景元",
      "enName": "Jing Yuan",
      "gbCatId": 22814,
      "pinyin": "jy"
    },
    {
      "id": "hanya",
      "name": "寒鸦",
      "enName": "Hanya",
      "gbCatId": 26600,
      "pinyin": "hy"
    },
    {
      "id": "rappa",
      "name": "乱破",
      "enName": "Rappa",
      "gbCatId": 32734,
      "pinyin": "lp"
    },
    {
      "id": "serval",
      "name": "希露瓦",
      "enName": "Serval",
      "gbCatId": 22821,
      "pinyin": "xlw"
    },
    {
      "id": "yukong",
      "name": "驭空",
      "enName": "Yukong",
      "gbCatId": 23976,
      "pinyin": "yk"
    },
    {
      "id": "argenti",
      "name": "银枝",
      "enName": "Argenti",
      "gbCatId": 26599,
      "pinyin": "yz"
    },
    {
      "id": "boothill",
      "name": "波提欧",
      "enName": "Boothill",
      "gbCatId": 30326,
      "pinyin": "bte"
    },
    {
      "id": "moze",
      "name": "貊泽",
      "enName": "Moze",
      "gbCatId": 31826,
      "pinyin": "mz"
    },
    {
      "id": "pela",
      "name": "佩拉",
      "enName": "Pela",
      "gbCatId": 22817,
      "pinyin": "pl"
    },
    {
      "id": "welt",
      "name": "瓦尔特",
      "enName": "Welt",
      "gbCatId": 22827,
      "pinyin": "wet"
    },
    {
      "id": "gepard",
      "name": "杰帕德",
      "enName": "Gepard",
      "gbCatId": 22810,
      "pinyin": "jpd"
    },
    {
      "id": "herta",
      "name": "黑塔",
      "enName": "Herta",
      "gbCatId": 22811,
      "pinyin": "ht"
    },
    {
      "id": "luocha",
      "name": "罗刹",
      "enName": "Luocha",
      "gbCatId": 23975,
      "pinyin": "ls"
    },
    {
      "id": "ratio",
      "name": "真理医生",
      "enName": "Dr. Ratio",
      "gbCatId": 26949,
      "pinyin": "zlys"
    },
    {
      "id": "jiaoqiu",
      "name": "椒丘",
      "enName": "Jiaoqiu",
      "gbCatId": 30950,
      "pinyin": "jq"
    },
    {
      "id": "lynx",
      "name": "玲可",
      "enName": "Lynx",
      "gbCatId": 23982,
      "pinyin": "lk"
    },
    {
      "id": "bailu",
      "name": "白露",
      "enName": "Bailu",
      "gbCatId": 22806,
      "pinyin": "bl"
    }
  ],
  "19567": [
    {
      "id": "all",
      "name": "全部角色",
      "enName": "All Characters",
      "gbCatId": null,
      "pinyin": "qbjs"
    },
    {
      "id": "miyabi",
      "name": "雅",
      "enName": "Hoshimi Miyabi",
      "gbCatId": 30579,
      "pinyin": "xjy"
    },
    {
      "id": "belle",
      "name": "女主",
      "enName": "Belle",
      "gbCatId": 30334,
      "pinyin": "l"
    },
    {
      "id": "nicole",
      "name": "妮可",
      "enName": "Nicole Demara",
      "gbCatId": 30346,
      "pinyin": "nk"
    },
    {
      "id": "yixuan",
      "name": "仪玄",
      "enName": "Yixuan",
      "gbCatId": 37289,
      "pinyin": "yx"
    },
    {
      "id": "ellen",
      "name": "艾莲",
      "enName": "Ellen Joe",
      "gbCatId": 30341,
      "pinyin": "al"
    },
    {
      "id": "jane",
      "name": "简",
      "enName": "Jane Doe",
      "gbCatId": 30580,
      "pinyin": "j"
    },
    {
      "id": "astra",
      "name": "耀嘉音",
      "enName": "Astra Yao",
      "gbCatId": 34740,
      "pinyin": "yjy"
    },
    {
      "id": "anby",
      "name": "安比",
      "enName": "Anby Demara",
      "gbCatId": 30336,
      "pinyin": "ab"
    },
    {
      "id": "yanagi",
      "name": "柳",
      "enName": "Yanagi Tsukishiro",
      "gbCatId": 33018,
      "pinyin": "ycl"
    },
    {
      "id": "remielle",
      "name": "蕾米埃尔",
      "enName": "Remielle Dan",
      "gbCatId": 47714,
      "pinyin": "lme"
    },
    {
      "id": "evelyn",
      "name": "伊芙琳",
      "enName": "Evelyn Chevalier",
      "gbCatId": 35123,
      "pinyin": "yfl"
    },
    {
      "id": "burnice",
      "name": "柏妮思",
      "enName": "Burnice White",
      "gbCatId": 32531,
      "pinyin": "bns"
    },
    {
      "id": "alice",
      "name": "爱丽丝",
      "enName": "Alice Thymefield",
      "gbCatId": 38196,
      "pinyin": "als"
    },
    {
      "id": "lucy",
      "name": "露西",
      "enName": "Luciana de Montefio",
      "gbCatId": 30344,
      "pinyin": "lx"
    },
    {
      "id": "qingyi",
      "name": "青衣",
      "enName": "Qingyi",
      "gbCatId": 30578,
      "pinyin": "qy"
    },
    {
      "id": "caesar",
      "name": "凯撒",
      "enName": "Caesar King",
      "gbCatId": 32164,
      "pinyin": "ks"
    },
    {
      "id": "vivian",
      "name": "薇薇安",
      "enName": "Vivian Banshee",
      "gbCatId": 36560,
      "pinyin": "wwa"
    },
    {
      "id": "zhuyuan",
      "name": "朱鸢",
      "enName": "Zhu Yuan",
      "gbCatId": 30350,
      "pinyin": "zy"
    },
    {
      "id": "yuzuha",
      "name": "柚叶",
      "enName": "Yuzuha Ukinami",
      "gbCatId": 38177,
      "pinyin": "fbyy"
    },
    {
      "id": "piper",
      "name": "派派",
      "enName": "Piper Wheel",
      "gbCatId": 30347,
      "pinyin": "pp"
    },
    {
      "id": "yeshunguang",
      "name": "叶瞬光",
      "enName": "Ye Shunguang",
      "gbCatId": 42116,
      "pinyin": "ysg"
    },
    {
      "id": "rina",
      "name": "丽娜",
      "enName": "Alexandrina Sebastiane",
      "gbCatId": 30335,
      "pinyin": "ln"
    },
    {
      "id": "velina",
      "name": "维琳娜",
      "enName": "Velina Airgid",
      "gbCatId": 46553,
      "pinyin": "wln"
    },
    {
      "id": "severian",
      "name": "赛维里安·洛威尔",
      "enName": "Severian Lowell",
      "gbCatId": null,
      "pinyin": "swlawe"
    },    {
      "id": "trigger",
      "name": "扳机",
      "enName": "Trigger",
      "gbCatId": 36133,
      "pinyin": "bj"
    },
    {
      "id": "jufufu",
      "name": "橘福福",
      "enName": "Ju Fufu",
      "gbCatId": 37309,
      "pinyin": "jff"
    },
    {
      "id": "soldier11",
      "name": "11号",
      "enName": "Soldier 11",
      "gbCatId": 30348,
      "pinyin": "11h"
    },
    {
      "id": "seed",
      "name": "席德",
      "enName": "Seed",
      "gbCatId": 39338,
      "pinyin": "xd"
    },
    {
      "id": "grace",
      "name": "格莉丝",
      "enName": "Grace Howard",
      "gbCatId": 30342,
      "pinyin": "gls"
    },
    {
      "id": "wise",
      "name": "男主",
      "enName": "Wise",
      "gbCatId": 30316,
      "pinyin": "z"
    },
    {
      "id": "liuyin",
      "name": "琉音",
      "enName": "Dialyn",
      "gbCatId": 41303,
      "pinyin": "ly"
    },
    {
      "id": "zhao",
      "name": "照",
      "enName": "Zhao",
      "gbCatId": 42118,
      "pinyin": "z"
    },
    {
      "id": "kelalei",
      "name": "克拉蕾",
      "enName": "Claret Flint",
      "gbCatId": 49001,
      "pinyin": "kll"
    },
    {
      "id": "yidhari",
      "name": "伊德海莉",
      "enName": "Yidhari Murphy",
      "gbCatId": 40880,
      "pinyin": "ydhl"
    },
    {
      "id": "koleda",
      "name": "珂蕾妲",
      "enName": "Koleda Belobog",
      "gbCatId": 30343,
      "pinyin": "kld"
    },
    {
      "id": "lucia",
      "name": "卢西娅",
      "enName": "Lucia Elowen",
      "gbCatId": 40361,
      "pinyin": "lxy"
    },
    {
      "id": "nekomata",
      "name": "猫又",
      "enName": "Nekomiya Mana",
      "gbCatId": 30345,
      "pinyin": "my"
    },
    {
      "id": "ssanby",
      "name": "零号·安比",
      "enName": "Soldier 0 Anby",
      "gbCatId": 35835,
      "pinyin": "lhab"
    },
    {
      "id": "airui",
      "name": "爱芮",
      "enName": "Aria",
      "gbCatId": 43004,
      "pinyin": "ar"
    },
    {
      "id": "bokena",
      "name": "波可娜",
      "enName": "Pulchra Fellini",
      "gbCatId": 35673,
      "pinyin": "bkn"
    },
    {
      "id": "orphie",
      "name": "奥菲丝&鬼火",
      "enName": "Orphie Magnusson",
      "gbCatId": 39946,
      "pinyin": "af"
    },
    {
      "id": "corin",
      "name": "可琳",
      "enName": "Corin Wickes",
      "gbCatId": 30340,
      "pinyin": "kl"
    },
    {
      "id": "billy",
      "name": "比利",
      "enName": "Billy Kid",
      "gbCatId": 30339,
      "pinyin": "bl"
    },
    {
      "id": "soukaku",
      "name": "苍角",
      "enName": "Soukaku",
      "gbCatId": 30349,
      "pinyin": "cj"
    },
    {
      "id": "cissia",
      "name": "希希芙",
      "enName": "Cissia",
      "gbCatId": 44398,
      "pinyin": "xxy"
    },
    {
      "id": "qianxia",
      "name": "千夏",
      "enName": "Sunna",
      "gbCatId": 43003,
      "pinyin": "qx"
    },
    {
      "id": "promeia",
      "name": "普罗米娅",
      "enName": "Promeia",
      "gbCatId": 45448,
      "pinyin": "plmy"
    },
    {
      "id": "lighter",
      "name": "莱特",
      "enName": "Lighter",
      "gbCatId": 33590,
      "pinyin": "lt"
    },
    {
      "id": "lycaon",
      "name": "莱卡恩",
      "enName": "Von Lycaon",
      "gbCatId": 30309,
      "pinyin": "lke"
    },
    {
      "id": "manato",
      "name": "真斗",
      "enName": "Komano Manato",
      "gbCatId": 40360,
      "pinyin": "jr"
    },
    {
      "id": "norma",
      "name": "诺姆",
      "enName": "Norma Hollowell",
      "gbCatId": 46552,
      "pinyin": "nm"
    },
    {
      "id": "harumasa",
      "name": "悠真",
      "enName": "Asaba Harumasa",
      "gbCatId": 34036,
      "pinyin": "qbyz"
    },
    {
      "id": "seth",
      "name": "赛斯",
      "enName": "Seth Lowell",
      "gbCatId": 30577,
      "pinyin": "ss"
    },
    {
      "id": "anton",
      "name": "安东",
      "enName": "Anton Ivanov",
      "gbCatId": 30337,
      "pinyin": "ad"
    },
    {
      "id": "banyue",
      "name": "般岳",
      "enName": "Banyue",
      "gbCatId": 41775,
      "pinyin": "by"
    },
    {
      "id": "pyrois",
      "name": "佩洛伊斯",
      "enName": "Pyrois",
      "gbCatId": 46646,
      "pinyin": "pls"
    },
    {
      "id": "hugo",
      "name": "雨果",
      "enName": "Hugo Vlad",
      "gbCatId": 36836,
      "pinyin": "yg"
    },
    {
      "id": "roxy",
      "name": "洛克茜",
      "enName": "Roxy Ifrita Pryce",
      "gbCatId": 49002,
      "pinyin": "lkx"
    },
    {
      "id": "ben",
      "name": "本",
      "enName": "Ben Bigger",
      "gbCatId": 30338,
      "pinyin": "b"
    },
    {
      "id": "bangboo",
      "name": "邦布",
      "enName": "Bangboo",
      "gbCatId": 30702,
      "pinyin": "bb"
    },
    {
      "id": "panyinhu",
      "name": "潘引壶",
      "enName": "Pan Yinhu",
      "gbCatId": 44809,
      "pinyin": "pyh"
    },
    {
      "id": "nangongyu",
      "name": "南宫羽",
      "enName": "Nangong Yu",
      "gbCatId": 43311,
      "pinyin": "ngy"
    },
    {
      "id": "sigrid",
      "name": "希格丽德",
      "enName": "Sigrid de L'Azur",
      "gbCatId": 47715,
      "pinyin": "xgld"
    },
    {
      "id": "phoenie",
      "name": "菲欧妮",
      "enName": "Phoenix Reffaella",
      "gbCatId": 50547,
      "pinyin": "fon"
    },
    {
      "id": "starlightbilly",
      "name": "星徽·比利",
      "enName": "Starlight Billy",
      "gbCatId": 46113,
      "pinyin": "xhb"
    },
    {
      "id": "hugie",
      "name": "休琪·赫蒙德",
      "enName": "Hugie Hermond",
      "gbCatId": null,
      "pinyin": "xqhmd"
    },
    {
      "id": "cecilia",
      "name": "塞西莉亚·罗蕾",
      "enName": "Cecilia Lorei",
      "gbCatId": null,
      "pinyin": "sxlyll"
    },
    {
      "id": "sunbringer",
      "name": "挽昼",
      "enName": "Sunbringer",
      "gbCatId": 52084,
      "pinyin": "wz"
    },
    {
      "id": "eldreda_sunbringer",
      "name": "艾尔妲·挽昼",
      "enName": "Eldreda Sunbringer",
      "gbCatId": 52085,
      "pinyin": "aedwz"
    },
    {
      "id": "lindverne_sunbringer",
      "name": "林德薇恩·挽昼",
      "enName": "Lindverne Sunbringer",
      "gbCatId": 52086,
      "pinyin": "ldwewz"
    },
    {
      "id": "dracaene_sunbringer",
      "name": "德蕾琪娜·挽昼",
      "enName": "Dracaene Sunbringer",
      "gbCatId": 52087,
      "pinyin": "dlqnwz"
    },
    {
      "id": "kafka",
      "name": "卡芙卡",
      "enName": "Kafka",
      "gbCatId": 52089,
      "pinyin": "kfk"
    },
    {
      "id": "robin",
      "name": "知更鸟",
      "enName": "Robin",
      "gbCatId": 52088,
      "pinyin": "zgn"
    }
  ],
  "20357": [
    {
      "id": "all",
      "name": "全部角色",
      "enName": "All Characters",
      "gbCatId": null,
      "pinyin": "qbjs"
    },
    {
      "id": "female_rover",
      "name": "女主",
      "enName": "Rover Female",
      "gbCatId": 30250,
      "pinyin": "pbz"
    },
    {
      "id": "changli",
      "name": "长离",
      "enName": "Changli",
      "gbCatId": 30265,
      "pinyin": "cl"
    },
    {
      "id": "shorekeeper",
      "name": "守岸人",
      "enName": "Shorekeeper",
      "gbCatId": 32220,
      "pinyin": "sar"
    },
    {
      "id": "yinlin",
      "name": "吟霖",
      "enName": "Yinlin",
      "gbCatId": 30261,
      "pinyin": "yl"
    },
    {
      "id": "camellya",
      "name": "椿",
      "enName": "Camellya",
      "gbCatId": 33179,
      "pinyin": "c"
    },
    {
      "id": "carlotta",
      "name": "珂莱塔",
      "enName": "Carlotta",
      "gbCatId": 34264,
      "pinyin": "klt"
    },
    {
      "id": "jinhsi",
      "name": "今汐",
      "enName": "Jinhsi",
      "gbCatId": 30264,
      "pinyin": "jx"
    },
    {
      "id": "male_rover",
      "name": "男主",
      "enName": "Rover Male",
      "gbCatId": 30249,
      "pinyin": "pbz"
    },
    {
      "id": "cartethyia",
      "name": "卡提希娅",
      "enName": "Cartethyia",
      "gbCatId": 37392,
      "pinyin": "ktxy"
    },
    {
      "id": "phoebe",
      "name": "菲比",
      "enName": "Phoebe",
      "gbCatId": 35119,
      "pinyin": "fb"
    },
    {
      "id": "cantarella",
      "name": "坎特蕾拉",
      "enName": "Cantarella",
      "gbCatId": 36003,
      "pinyin": "ktll"
    },
    {
      "id": "chisa",
      "name": "千咲",
      "enName": "Chisa",
      "gbCatId": 41155,
      "pinyin": "qx"
    },
    {
      "id": "aemeath",
      "name": "爱弥斯",
      "enName": "Aemeath",
      "gbCatId": 43048,
      "pinyin": "ams"
    },
    {
      "id": "augusta",
      "name": "奥古斯塔",
      "enName": "Augusta",
      "gbCatId": 39143,
      "pinyin": "agst"
    },
    {
      "id": "iuno",
      "name": "尤诺",
      "enName": "Iuno",
      "gbCatId": 39624,
      "pinyin": "zn"
    },
    {
      "id": "zani",
      "name": "赞妮",
      "enName": "Zani",
      "gbCatId": 36665,
      "pinyin": "zn"
    },
    {
      "id": "sanhua",
      "name": "散华",
      "enName": "Sanhua",
      "gbCatId": 30252,
      "pinyin": "sh"
    },
    {
      "id": "lupa",
      "name": "露帕",
      "enName": "Lupa",
      "gbCatId": 37891,
      "pinyin": "lp"
    },
    {
      "id": "hiyuki",
      "name": "绯雪",
      "enName": "Hiyuki",
      "gbCatId": 44603,
      "pinyin": "fx"
    },
    {
      "id": "phrolova",
      "name": "弗洛洛",
      "enName": "Phrolova",
      "gbCatId": 38371,
      "pinyin": "fll"
    },
    {
      "id": "lynae",
      "name": "琳奈",
      "enName": "Lynae",
      "gbCatId": 41929,
      "pinyin": "ln"
    },
    {
      "id": "zhezhi",
      "name": "折枝",
      "enName": "Zhezhi",
      "gbCatId": 30472,
      "pinyin": "zz"
    },
    {
      "id": "baizhi",
      "name": "白芷",
      "enName": "Baizhi",
      "gbCatId": 30251,
      "pinyin": "bz"
    },
    {
      "id": "galbrena",
      "name": "嘉贝莉娜",
      "enName": "Galbrena",
      "gbCatId": 40281,
      "pinyin": "jbln"
    },
    {
      "id": "ciaccona",
      "name": "夏空",
      "enName": "Ciaccona",
      "gbCatId": 36990,
      "pinyin": "qk"
    },
    {
      "id": "jianxin",
      "name": "鉴心",
      "enName": "Jianxin",
      "gbCatId": 30263,
      "pinyin": "jx"
    },
    {
      "id": "qingxiao",
      "name": "清宵",
      "enName": "Qingxiao",
      "gbCatId": 46596,
      "pinyin": "qx"
    },
    {
      "id": "yangyang",
      "name": "秧秧",
      "enName": "Yangyang",
      "gbCatId": 30246,
      "pinyin": "yy"
    },
    {
      "id": "danjin",
      "name": "丹瑾",
      "enName": "Danjin",
      "gbCatId": 30255,
      "pinyin": "dj"
    },
    {
      "id": "suisui",
      "name": "穗穗",
      "enName": "Suisui",
      "gbCatId": 46595,
      "pinyin": "ss"
    },
    {
      "id": "mornye",
      "name": "莫宁",
      "enName": "Mornye",
      "gbCatId": 41930,
      "pinyin": "men"
    },
    {
      "id": "chixia",
      "name": "炽霞",
      "enName": "Chixia",
      "gbCatId": 30247,
      "pinyin": "cx"
    },
    {
      "id": "verina",
      "name": "维里奈",
      "enName": "Verina",
      "gbCatId": 30248,
      "pinyin": "wln"
    },
    {
      "id": "taoqi",
      "name": "桃祈",
      "enName": "Taoqi",
      "gbCatId": 30254,
      "pinyin": "tq"
    },
    {
      "id": "encore",
      "name": "安可",
      "enName": "Encore",
      "gbCatId": 30253,
      "pinyin": "ak"
    },
    {
      "id": "lucilla",
      "name": "洛瑟菈",
      "enName": "Lucilla",
      "gbCatId": 44604,
      "pinyin": "lsl"
    },
    {
      "id": "xiangliyao",
      "name": "相里要",
      "enName": "Xiangli Yao",
      "gbCatId": 30471,
      "pinyin": "xly"
    },
    {
      "id": "jiyan",
      "name": "忌炎",
      "enName": "Jiyan",
      "gbCatId": 30256,
      "pinyin": "jy"
    },
    {
      "id": "calcharo",
      "name": "卡卡罗",
      "enName": "Calcharo",
      "gbCatId": 30262,
      "pinyin": "kkl"
    },
    {
      "id": "roccia",
      "name": "洛可可",
      "enName": "Roccia",
      "gbCatId": 34733,
      "pinyin": "lqy"
    },
    {
      "id": "lumi",
      "name": "灯灯",
      "enName": "Lumi",
      "gbCatId": 33764,
      "pinyin": "dd"
    },
    {
      "id": "youhu",
      "name": "釉瑚",
      "enName": "Youhu",
      "gbCatId": 33791,
      "pinyin": "yh"
    },
    {
      "id": "mortefi",
      "name": "莫特斐",
      "enName": "Mortefi",
      "gbCatId": 30258,
      "pinyin": "mtf"
    },
    {
      "id": "yuanwu",
      "name": "渊武",
      "enName": "Yuanwu",
      "gbCatId": 30260,
      "pinyin": "yw"
    },
    {
      "id": "lingyang",
      "name": "凌阳",
      "enName": "Lingyang",
      "gbCatId": 30259,
      "pinyin": "ly"
    },
    {
      "id": "aalto",
      "name": "秋水",
      "enName": "Aalto",
      "gbCatId": 30257,
      "pinyin": "qs"
    },
    {
      "id": "brant",
      "name": "布兰特",
      "enName": "Brant",
      "gbCatId": 35523,
      "pinyin": "blt"
    },
    {
      "id": "buling",
      "name": "卜灵",
      "enName": "Buling",
      "gbCatId": 41161,
      "pinyin": "bl"
    },
    {
      "id": "denia",
      "name": "达妮娅",
      "enName": "Denia",
      "gbCatId": 44602,
      "pinyin": "dny"
    },
    {
      "id": "hsin",
      "name": "心",
      "enName": "Hsin",
      "gbCatId": 46598,
      "pinyin": "x"
    },
    {
      "id": "jingran",
      "name": "景燃",
      "enName": "Jingran",
      "gbCatId": 46597,
      "pinyin": "jr"
    },
    {
      "id": "lily",
      "name": "莉莉",
      "enName": "Lily",
      "gbCatId": 51218,
      "pinyin": "ll"
    },
    {
      "id": "lucy",
      "name": "露西",
      "enName": "Lucy",
      "gbCatId": 46187,
      "pinyin": "lx"
    },
    {
      "id": "luuk",
      "name": "陆·赫斯",
      "enName": "Luuk",
      "gbCatId": 43761,
      "pinyin": "lhs"
    },
    {
      "id": "qiuyuan",
      "name": "仇远",
      "enName": "Qiuyuan",
      "gbCatId": 40825,
      "pinyin": "qy"
    },
    {
      "id": "rebecca",
      "name": "丽贝卡",
      "enName": "Rebecca",
      "gbCatId": 46188,
      "pinyin": "lbk"
    },
    {
      "id": "sigrika",
      "name": "希格莉卡",
      "enName": "Sigrika",
      "gbCatId": 44420,
      "pinyin": "xglk"
    },
    {
      "id": "suoming",
      "name": "锁暝",
      "enName": "Suoming",
      "gbCatId": 46593,
      "pinyin": "sm"
    },
    {
      "id": "yangyang_xuanling",
      "name": "秧秧·玄翎",
      "enName": "Yangyang: Xuanling",
      "gbCatId": 46594,
      "pinyin": "yyxl"
    }
  ],
  "21842": [
    {
      "id": "all",
      "name": "全部角色",
      "enName": "All Characters",
      "gbCatId": null,
      "pinyin": "qbjs"
    },
    {
      "id": "endministrator_f",
      "name": "女主",
      "enName": "Endministrator (F)",
      "gbCatId": 42719,
      "pinyin": "glyn"
    },
    {
      "id": "yvonne",
      "name": "伊冯",
      "enName": "Yvonne",
      "gbCatId": 42742,
      "pinyin": "yf"
    },
    {
      "id": "zhuangfangyi",
      "name": "庄方宜",
      "enName": "Zhuang Fangyi",
      "gbCatId": 44984,
      "pinyin": "zfy"
    },
    {
      "id": "laevatain",
      "name": "莱万汀",
      "enName": "Laevatain",
      "gbCatId": 42734,
      "pinyin": "lwt"
    },
    {
      "id": "perlica",
      "name": "佩丽卡",
      "enName": "Perlica",
      "gbCatId": 42737,
      "pinyin": "plk"
    },
    {
      "id": "gilberta",
      "name": "洁尔佩塔",
      "enName": "Gilberta",
      "gbCatId": 42733,
      "pinyin": "jept"
    },
    {
      "id": "lastrite",
      "name": "别礼",
      "enName": "Last Rite",
      "gbCatId": 42735,
      "pinyin": "bl"
    },
    {
      "id": "chenqianyu",
      "name": "陈千语",
      "enName": "Chen Qianyu",
      "gbCatId": 42728,
      "pinyin": "cqy"
    },
    {
      "id": "fluorite",
      "name": "萤石",
      "enName": "Fluorite",
      "gbCatId": 42732,
      "pinyin": "ys"
    },
    {
      "id": "mifu",
      "name": "弭弗",
      "enName": "Mi Fu",
      "gbCatId": 46272,
      "pinyin": "mf"
    },
    {
      "id": "typhoeus",
      "name": "提弗洛斯",
      "enName": "Typhoeus",
      "gbCatId": 48868,
      "pinyin": "tfls"
    },
    {
      "id": "ember",
      "name": "余烬",
      "enName": "Ember",
      "gbCatId": 42730,
      "pinyin": "yj"
    },
    {
      "id": "liino",
      "name": "梨诺",
      "enName": "Liino",
      "gbCatId": 48075,
      "pinyin": "ln"
    },
    {
      "id": "arcane",
      "name": "诀",
      "enName": "Arcane",
      "gbCatId": 47395,
      "pinyin": "j"
    },
    {
      "id": "tangtang",
      "name": "汤汤",
      "enName": "Tangtang",
      "gbCatId": 44247,
      "pinyin": "tt"
    },
    {
      "id": "akekuri",
      "name": "秋栗",
      "enName": "Akekuri",
      "gbCatId": 42721,
      "pinyin": "akkl"
    },
    {
      "id": "xaihi",
      "name": "赛希",
      "enName": "Xaihi",
      "gbCatId": 42741,
      "pinyin": "sx"
    },
    {
      "id": "endministrator_m",
      "name": "男主",
      "enName": "Endministrator (M)",
      "gbCatId": 42720,
      "pinyin": "glyn"
    },
    {
      "id": "arclight",
      "name": "弧光",
      "enName": "Arclight",
      "gbCatId": 42724,
      "pinyin": "hg"
    },
    {
      "id": "avywenna",
      "name": "艾维文娜",
      "enName": "Avywenna",
      "gbCatId": 42726,
      "pinyin": "awwn"
    },
    {
      "id": "ardelia",
      "name": "艾尔黛拉",
      "enName": "Ardelia",
      "gbCatId": 42725,
      "pinyin": "aedly"
    },
    {
      "id": "pogranichnik",
      "name": "骏卫",
      "enName": "Pogranichnik",
      "gbCatId": 42738,
      "pinyin": "bjsw"
    },
    {
      "id": "wulfgard",
      "name": "狼卫",
      "enName": "Wulfgard",
      "gbCatId": 42740,
      "pinyin": "lw"
    },
    {
      "id": "estella",
      "name": "埃特拉",
      "enName": "Estella",
      "gbCatId": 42731,
      "pinyin": "asdl"
    },
    {
      "id": "rossi",
      "name": "洛茜",
      "enName": "Rossi",
      "gbCatId": 44510,
      "pinyin": "lx"
    },
    {
      "id": "camille",
      "name": "卡缪",
      "enName": "Camille",
      "gbCatId": 46924,
      "pinyin": "kme"
    },
    {
      "id": "antal",
      "name": "安塔尔",
      "enName": "Antal",
      "gbCatId": 42723,
      "pinyin": "ate"
    },
    {
      "id": "lifeng",
      "name": "黎风",
      "enName": "Lifeng",
      "gbCatId": 42736,
      "pinyin": "lf"
    },
    {
      "id": "catcher",
      "name": "卡契尔",
      "enName": "Catcher",
      "gbCatId": 42727,
      "pinyin": "bs"
    },
    {
      "id": "snowshine",
      "name": "昼雪",
      "enName": "Snowshine",
      "gbCatId": 42739,
      "pinyin": "zx"
    },
    {
      "id": "alesh",
      "name": "阿列什",
      "enName": "Alesh",
      "gbCatId": 42722,
      "pinyin": "als"
    },
    {
      "id": "dapan",
      "name": "大潘",
      "enName": "Da Pan",
      "gbCatId": 42729,
      "pinyin": "dp"
    },
    {
      "id": "si",
      "name": "祀",
      "enName": "Si",
      "gbCatId": 50297,
      "pinyin": "s"
    },
    {
      "id": "minghe",
      "name": "明河",
      "enName": "Argent Flow",
      "gbCatId": null,
      "pinyin": "mh"
    },
    {
      "id": "purrchena",
      "name": "噗切娜",
      "enName": "Purrchena",
      "gbCatId": null,
      "pinyin": "pqn"
    },
    {
      "id": "kay",
      "name": "小刻",
      "enName": "Kay",
      "gbCatId": 51898,
      "pinyin": "xk"
    },
    {
      "id": "mimino",
      "name": "米米诺",
      "enName": "Mimino",
      "gbCatId": null,
      "pinyin": "mmn"
    }
  ]
};

const GAME_KEY_TO_ID = {
  endfield: 21842,
  zzz: 19567,
  "wuthering-waves": 20357,
  wuwa: 20357,
  "honkai-star-rail": 18366,
  hsr: 18366,
  genshin: 8552,
  gi: 8552,
  "honkai-impact-3rd": 10349,
  hi3: 10349
};

const CN_NAME_ALIASES = {
  "星见雅": "雅",
  "铃 (女主)": "女主",
  "铃(女主)": "女主",
  "铃": "女主",
  "belle": "女主",
  "哲 (男主)": "男主",
  "哲(男主)": "男主",
  "哲": "男主",
  "wise": "男主",
  "月城柳": "柳",
  "雷米尔": "蕾米埃尔",
  "浮波柚叶": "柚叶",
  "叶舜光": "叶瞬光",
  "薇莉娜": "维琳娜",
  "赛维里安": "赛维里安·洛威尔",
  "塞维里安": "赛维里安·洛威尔",
  "Severian": "赛维里安·洛威尔",
  "Severian Lowell": "赛维里安·洛威尔",
  "浅羽悠真": "悠真",
  "伊德哈里": "伊德海莉",
  "露西亚": "卢西娅",
  "茜西亚": "希希芙",
  "普罗梅亚": "普罗米娅",
  "间人": "真斗",
  "诺玛": "诺姆",
  "伴月": "般岳",
  "皮洛斯": "佩洛伊斯",
  "奥菲": "奥菲丝&鬼火",
  "零号安比": "零号·安比",
  "零号·安比（安比）": "零号·安比",
  "管理员 (女)": "女主",
  "管理员(女)": "女主",
  "管理员 (男)": "男主",
  "管理员(男)": "男主",
  "管理员女": "女主",
  "管理员男": "男主",
  "女管理员": "女主",
  "男管理员": "男主",
  "庄芳仪": "庄方宜",
  "米芙": "弭弗",
  "Mi Fu": "弭弗",
  "Mifu": "弭弗",
  "提弗洛斯": "提弗洛斯",
  "Typhoeus": "提弗洛斯",
  "莉诺": "梨诺",
  "阿克库里": "秋栗",
  "阿尔黛莉亚": "艾尔黛拉",
  "边境哨卫": "骏卫",
  "卡米尔": "卡缪",
  "卡繆": "卡缪",
  "Argent Flow": "明河",
  "ArgentFlow": "明河",
  "Purrchena": "噗切娜",
  "捕手": "卡契尔",
  "艾丝黛拉": "埃特拉",
  "星 (女开拓者)": "女主",
  "星(女开拓者)": "女主",
  "穹 (男开拓者)": "男主",
  "穹(男开拓者)": "男主",
  "女开拓者": "女主",
  "男开拓者": "男主",
  "开拓者 (女)": "女主",
  "开拓者 (男)": "男主",
  "开拓者(女)": "女主",
  "开拓者(男)": "男主",
  "开拓者女": "女主",
  "开拓者男": "男主",
  "星": "女主",
  "穹": "男主",
  "阮·梅": "阮梅",
  "托帕": "托帕&账账",
  "三月七": "三月七-存护",
  "三月七·存护": "三月七-存护",
  "三月七·巡猎": "三月七-巡猎",
  "卡斯托丽丝": "遐蝶",
  "风信子": "风堇",
  "塞壬": "昔涟",
  "法伊农": "白厄",
  "永夜": "长夜月",
  "归忘之流萤/停云": "忘归人",
  "归忘之流萤": "忘归人",
  "丹恒·饮月": "丹恒-饮月",
  "漂泊者 (女主)": "女主",
  "漂泊者(女主)": "女主",
  "漂泊者 (男主)": "男主",
  "漂泊者(男主)": "男主",
  "漂泊者女": "女主",
  "漂泊者男": "男主",
  "漂泊者(女)": "女主",
  "漂泊者(男)": "男主",
  "女漂泊者": "女主",
  "男漂泊者": "男主",
  "卡特西娅": "卡提希娅",
  "艾蜜斯": "爱弥斯",
  "朱诺": "尤诺",
  "卢帕": "露帕",
  "莱奈": "琳奈",
  "迦布丽娜": "嘉贝莉娜",
  "泱泱": "秧秧",
  "荧 (女主)": "女主",
  "荧(女主)": "女主",
  "空 (男主)": "男主",
  "空(男主)": "男主",
  "旅行者 (女)": "女主",
  "旅行者 (男)": "男主",
  "旅行者(女)": "女主",
  "旅行者(男)": "男主",
  "女旅行者": "女主",
  "男旅行者": "男主",
  "阿蕾奇诺 (仆人)": "阿蕾奇诺",
  "阿蕾奇诺(仆人)": "阿蕾奇诺",
  "仆人": "阿蕾奇诺",
  "奥秘": "诀",
  "李织烟": "诀",
  // 提弗洛斯(Typhoeus) 与 弭弗(Mi Fu) 是终末地两个独立干员，不能互相归一
  "提丰": "提弗洛斯",
  "Typhon": "提弗洛斯",
  "阿莉亚": "爱芮",
  "艾莉亚": "爱芮",
  "Aria": "爱芮",
  "Aria (Robot)": "爱芮",
  "黛琳": "琉音",
  "Dialyn": "琉音",
  "克拉蕾特": "克拉蕾",
  "Claret": "克拉蕾",
  "普尔克拉": "波可娜",
  "普洱克拉": "波可娜",
  "Pulchra": "波可娜",
  "苏娜": "千夏",
  "Sunna": "千夏",
  "大潘": "潘引壶",
  "Da Pan": "潘引壶",
  "Pan Yinhu": "潘引壶",
  "南宫羽": "南宫羽",
  "Nangong Yu": "南宫羽",
  "希格丽德": "希格丽德",
  "Sigrid": "希格丽德",
  "Sigrid de L'Azur": "希格丽德",
  "希格丽德·德·拉苏尔": "希格丽德",
  "希格莉德": "希格丽德",
  "希格莉德·德拉叙尔": "希格丽德",
  "菲欧妮": "菲欧妮",
  "菲欧妮·蕾法爱菈": "菲欧妮",
  "菲尼克斯": "菲欧妮",
  "菲尼克斯·雷菲拉": "菲欧妮",
  "雷菲拉": "菲欧妮",
  "Phoenix": "菲欧妮",
  "Phoenix Reffaella": "菲欧妮",
  "星徽·比利": "星徽·比利",
  "星徽比利": "星徽·比利",
  "星光比利": "星徽·比利",
  "星辉比利": "星徽·比利",
  "Starlight Billy": "星徽·比利",
  "Starlight": "星徽·比利",
  "祀": "祀",
  "Si": "祀",
  // 鸣潮 3.6-3.8 新角色与旧译名兼容（旧版本误译会在磁盘上留下同名目录，必须继续归一）
  "恰空": "夏空",
  "Ciaccona": "夏空",
  "洛琪亚": "洛可可",
  "Roccia": "洛可可",
  "莫尔奈": "莫宁",
  "Mornye": "莫宁",
  "青霄": "清宵",
  "Qingxiao": "清宵",
  "Brant": "布兰特",
  "Buling": "卜灵",
  "Denia": "达妮娅",
  "达尼娅": "达妮娅",
  "Hsin": "心",
  "Jingran": "景燃",
  "Lily": "莉莉",
  "Lucy": "露西",
  "Luuk": "陆·赫斯",
  "陆赫斯": "陆·赫斯",
  "Qiuyuan": "仇远",
  "Qiu Yuan": "仇远",
  "Rebecca": "丽贝卡",
  "Sigrika": "希格莉卡",
  "Suoming": "锁暝",
  "鎖暝": "锁暝",
  "Yangyang: Xuanling": "秧秧·玄翎",
  "Yangyang Xuanling": "秧秧·玄翎",
  "秧秧玄翎": "秧秧·玄翎",
  "秧秧・玄翎": "秧秧·玄翎",
  "玄翎": "秧秧·玄翎",
  // 2026-12 新角色与形态名：保留常见英文名/异译，避免同一角色生成多个目录
  "Kafka": "卡芙卡",
  "Robin": "知更鸟",
  "Hugie": "休琪·赫蒙德",
  "Hugie Hermond": "休琪·赫蒙德",
  "休琪": "休琪·赫蒙德",
  "Cecilia": "塞西莉亚·罗蕾",
  "Cecilia Lorei": "塞西莉亚·罗蕾",
  "塞西莉亚": "塞西莉亚·罗蕾",
  "Sunbringer": "挽昼",
  "Eldreda": "艾尔妲·挽昼",
  "Eldreda Sunbringer": "艾尔妲·挽昼",
  "艾尔妲": "艾尔妲·挽昼",
  "艾尔妲・挽昼": "艾尔妲·挽昼",
  "Lindverne": "林德薇恩·挽昼",
  "Lindverne Sunbringer": "林德薇恩·挽昼",
  "林德薇恩": "林德薇恩·挽昼",
  "林德维恩": "林德薇恩·挽昼",
  "林德薇恩・挽昼": "林德薇恩·挽昼",
  "Dracaene": "德蕾琪娜·挽昼",
  "Dracaene Sunbringer": "德蕾琪娜·挽昼",
  "德蕾琪娜": "德蕾琪娜·挽昼",
  "德雷琪娜": "德蕾琪娜·挽昼",
  "德蕾琪娜・挽昼": "德蕾琪娜·挽昼",
  "Kay": "小刻",
  "Mimino": "米米诺",
  "米米洛": "米米诺"
};

function resolveGameId(val) {
  if (typeof val === "number" && !isNaN(val)) return val;
  if (!val) return 19567;
  const str = String(val).trim().toLowerCase();
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  return GAME_KEY_TO_ID[str] || 19567;
}

function getCharactersForGame(gameId) {
  const resolved = resolveGameId(gameId);
  return CHARACTERS_BY_GAME[resolved] || CHARACTERS_BY_GAME[19567] || [];
}

/**
 * 将任意角色名称（包含 GameBanana 翻译、非正式译名、带括号别名等）严格统一为国服官方标准角色名
 */
function normalizeCharacterName(rawName, gameId = null) {
  if (!rawName || typeof rawName !== 'string') return '';
  const trimmed = rawName.trim();
  if (!trimmed) return '';

  // 1. 优先查显式别名字典
  if (CN_NAME_ALIASES[trimmed]) {
    return CN_NAME_ALIASES[trimmed];
  }

  // 2. 移除尾随的多余括号说明，如 "xxx (女主)" -> "xxx"
  // 若剥离括号后能够匹配别名字典则转换
  const bracketMatch = trimmed.match(/^(.+?)\s*[\(（][^\)）]+[\)）]$/);
  if (bracketMatch) {
    const core = bracketMatch[1].trim();
    if (CN_NAME_ALIASES[core]) {
      return CN_NAME_ALIASES[core];
    }
  }

  return trimmed;
}

/**
 * 智能根据 GameBanana 模组详情自动识别推断所属官方角色
 * @param {object} modInfo - GameBanana 模组对象
 * @param {string|number} [gameId] - 游戏 ID
 * @returns {string|null} 匹配到的官方标准角色名，未匹配返回 null
 */
function detectCharacterForMod(modInfo: any, gameId?: string | number): string | null {
  if (!modInfo) return null;
  const chars = getCharactersForGame(gameId);
  if (!chars || chars.length === 0) return null;

  // 1. 根据 GameBanana Category ID 精准匹配
  const subCatId = modInfo.subCategory?.id ? parseInt(modInfo.subCategory.id, 10) : null;
  const rootCatId = modInfo.rootCategory?.id ? parseInt(modInfo.rootCategory.id, 10) : null;
  const catId = modInfo.categoryId ? parseInt(modInfo.categoryId, 10) : null;
  const targetGbCatIds = [subCatId, rootCatId, catId].filter((id) => id && !isNaN(id));

  for (const tid of targetGbCatIds) {
    const match = chars.find((c: any) => c.gbCatId && parseInt(c.gbCatId, 10) === tid);
    if (match && match.name && match.id !== 'all') {
      return normalizeCharacterName(match.name, gameId);
    }
  }

  // 2. 根据 SubCategory / RootCategory / Category 名称匹配
  const catNames = [
    modInfo.subCategory?.name,
    modInfo.rootCategory?.name,
    typeof modInfo.category === 'object' ? modInfo.category?.name : modInfo.category,
    modInfo.categoryName
  ].filter(Boolean).map((s: string) => String(s).trim());

  for (const cName of catNames) {
    const norm = normalizeCharacterName(cName, gameId);
    const charFound = chars.find(
      (c: any) =>
        c.id !== 'all' &&
        (c.name.toLowerCase() === norm.toLowerCase() ||
         (c.enName && c.enName.toLowerCase() === cName.toLowerCase()))
    );
    if (charFound) return normalizeCharacterName(charFound.name, gameId);
  }

  // 3. 从 Mod 标题名称中进行全角色分词匹配 (长词优先)
  const modTitle = String(modInfo.name || '').toLowerCase();
  const sortedChars = [...chars.filter((c: any) => c.id !== 'all')].sort((a: any, b: any) => {
    const lenA = Math.max(a.name?.length || 0, a.enName?.length || 0);
    const lenB = Math.max(b.name?.length || 0, b.enName?.length || 0);
    return lenB - lenA;
  });

  for (const c of sortedChars) {
    if (c.name && c.name.length >= 2 && modTitle.includes(c.name.toLowerCase())) {
      return normalizeCharacterName(c.name, gameId);
    }
    if (c.enName && c.enName.length >= 3 && modTitle.includes(c.enName.toLowerCase())) {
      return normalizeCharacterName(c.name, gameId);
    }
  }

  // 4. 单字中文名与短英文名（如「祀」「Si」）无法用子串安全匹配，改按词边界命中
  // 为什么加词边界：不加会把 "Si" 匹配进 "Silicone"、"Design" 之类无关标题
  for (const c of sortedChars) {
    if (c.name && c.name.length === 1 && new RegExp(`(^|[^\\u4e00-\\u9fa5])${c.name}([^\\u4e00-\\u9fa5]|$)`).test(String(modInfo.name || ''))) {
      return normalizeCharacterName(c.name, gameId);
    }
    if (c.enName && c.enName.length <= 3 && new RegExp(`(^|[^a-z])${c.enName.toLowerCase()}([^a-z]|$)`, 'i').test(modTitle)) {
      return normalizeCharacterName(c.name, gameId);
    }
  }

  // 5. 英文名首词匹配（如 "Phoenix Reffaella" 出现在标题里时只写了 "Phoenix"）
  // 为什么放最后：首词太泛（Billy / Grace），只有前面都没命中才用它兜底
  for (const c of sortedChars) {
    const firstWord = String(c.enName || '').trim().split(/\s+/)[0].toLowerCase();
    if (firstWord.length < 4) continue;
    if (new RegExp(`(^|[^a-z])${firstWord}([^a-z]|$)`).test(modTitle)) {
      return normalizeCharacterName(c.name, gameId);
    }
  }

  return null;
}

export {
  CHARACTERS_BY_GAME,
  getCharactersForGame,
  resolveGameId,
  normalizeCharacterName,
  detectCharacterForMod,
  CN_NAME_ALIASES
};
