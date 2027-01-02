/**
 * lyw Super Gallery — C 站画廊端口守卫
 *
 * 现状：节点只保留「正向提示词 / 图片」两个输出。
 * 旧工作流里可能还存着 4 个输出槽（含两个「信息」），LiteGraph 恢复节点时会
 * 按存档重建，导致界面上多出幽灵端口。这里在节点创建 / 载入时把输出强制收敛
 * 到这两个，并顺手改名，避免出现重复端口。
 */
import { app } from "/scripts/app.js";

const WANTED = [
    { name: "positive_prompt", type: "STRING" },
    { name: "image", type: "IMAGE" },
];

function normalizeOutputs(node) {
    if (!node || node.comfyClass !== "SuperCivitaiGalleryNode") return;
    try {
        // 多出来的槽（旧存档里的 info / negative 之类）直接删掉
        while (node.outputs && node.outputs.length > WANTED.length) {
            node.removeOutput(node.outputs.length - 1);
        }
        if (!node.outputs) node.outputs = [];
        WANTED.forEach((want, i) => {
            if (!node.outputs[i]) {
                node.addOutput(want.name, want.type);
            } else {
                node.outputs[i].name = want.name;
                node.outputs[i].type = want.type;
            }
        });
        node.setDirtyCanvas?.(true, true);
    } catch (e) {
        /* 端口收敛失败时保持原样，不影响节点本身 */
    }
}

app.registerExtension({
    name: "LYW.MA.SuperGallery.CivitaiOutputsGuard",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "SuperCivitaiGalleryNode") return;

        // 新节点从定义源头就只给两个槽
        nodeData.output = WANTED.map(o => o.type);
        nodeData.output_name = WANTED.map(o => o.name);
        nodeData.output_is_list = WANTED.map(() => false);

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            normalizeOutputs(this);
            return r;
        };

        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const r = onConfigure?.apply(this, arguments);
            normalizeOutputs(this);
            return r;
        };
    },
});
