// Same synthetic inputs on all surfaces. No real documents, accounts, URLs or submission actions.
const sentence = "用模拟数据做一页机器人抓取看板：方块成功18次共20次，圆柱成功21次共30次，球成功9次共10次。列出各组成功率、合并成功率、最弱组和一条改进建议。深色横条图。只在本次新任务目录新建一个离线文件grasp5893.html，内嵌样式，不用脚本，不联网，不读其他文件。完成后简短回复总成功率和最弱组。";
const long = (length: number) => "坐标  R2=42; left + right. ".repeat(100).slice(0, length - 2) + "结束";
export const cases = [
  ["zh", "一只机械臂正在抓取蓝色的圆柱。"], ["en", "Uppercase ABC and lowercase xyz, 123!"],
  ["mixed", "WPS E2E | 中文输入验证 662212"], ["task", sentence],
  ["path", String.raw`  D:\abc 资料\two  spaces\report_01.html  `],
  ["unicode", "圆柱 🧪 • e\u0301 ≠ é，标点：#% & <x> ' + ?"],
  ["500", long(500)], ["2000", long(2000)],
  ["lines", "第一行  A\n第二行 B\n\n第四行  42"],
] as const;
