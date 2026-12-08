# 常见 LoRA 加载器：清单存在哪、怎么表示「停用」

> 这份文档是「模型缺失补全」采集逻辑的对照表。改 `mplCollectCanvasModelRefs` 之前先看这里，
> 免得只在原生 `LoraLoader` 上试通，换了别人工作流的加载器就整段扫不出来（12/08 WeiLin 堆就踩过）。
> 每一条都注明「清单在哪个控件 / 条目字段长什么样 / 停用怎么表达」。

## 采集入口只改这几处

| 位置 | 作用 |
| --- | --- |
| `mplCollectCanvasModelRefs` 的 `node.widgets` 循环 | 已实例化节点，读实时控件值 |
| 同一函数的 `walkNodes` | 序列化补扫（子图定义、控件还没实例化的节点只留 `widgets_values`） |
| `mplLoraEntryFromObject` / `mplLoraStackEntries` | 把「一条 LoRA」从对象/JSON 串里解析出来，含启用判定 |
| `mplWeilinActiveEntries` | WeiLin 堆专用：`lora_str` + `temp_lora_str` 合并去重 |
| `mplLorasFromApiPrompt` | API prompt（`inputs`）分支导入 LoRA 串时用 |

判定规则统一在 `mplLoraSlotOn(obj, includeOff)`：
`on / enabled / active / switch` 为假值，或 `hidden` 为真值 → 未启用。
`includeOff = true`（面板勾了「全部扫描」）时一律视为启用，把停用项也收进来。

## 各加载器的机制

### 1. 原生 ComfyUI（core）
`LoraLoader` / `LoraLoaderModelOnly`

- 清单：单槽，控件 `lora_name`（下拉，值为 `相对路径/x.safetensors`）
- 权重：`strength_model` / `strength_clip`
- 停用：把 `lora_name` 选成 `None`（不是开关，靠值本身），或节点 `mode 2/4`
- 采集结果：走通用控件扫描，`lora_name(_N)?` 命中 → 目录 `loras`

### 2. WeiLin-Comfyui-Tools（`WeiLinPromptUI` / `WithoutLora` / `OnlyLoraStack`）
即节点标题里的「WeiLin LoRA堆」「WeiLin 全能提示词编辑器」

- 清单：**两个隐藏控件**
  - `lora_str`：真正生效的 JSON 数组（运行时只读它）
  - `temp_lora_str`：编辑器里的完整堆，**含未启用项**
- 条目字段：`{ "lora": "krea2\\x.safetensors", "weight": 0.8, "text_encoder_weight": 0.7, "trigger_weight": 1 }`
  （`weight`=模型权重，`text_encoder_weight`=CLIP 权重，**不是** `strength_model/strength_clip`）
- 停用：条目里 **`hidden: true`**（编辑器里的「隐藏/显示」开关，只在 `temp_lora_str` 里出现）
- 另一个来源：提示词正文里的 `<wlr:name:modelW:clipW:triggerW>` 标签（文本导入 / 导出路径）
- 采集结果：`mplWeilinActiveEntries(node, includeOff)`，默认只留启用项；`includeOff` 时把 `temp_lora_str` 里 `hidden` 的也收进来

### 3. rgthree-comfy：`Power Lora Loader (rgthree)`
- 清单：**动态控件** `lora_1`、`lora_2` …（`node.widgets` 里能数到几个就有几条）
- 条目字段：控件值本身是对象 `{ on, lora, strength, strengthTwo }`
- 停用：`on: false`（右键 Toggle），或 `strength`/`strengthTwo` 全为 0
- 备注：API prompt 的 `inputs` 里同名 key 也是这个对象，`on` 为假即不加载
- 采集结果：走通用控件扫描（控件名以 `lora_` 开头 → 猜成 LoRA）；`mplWidgetSlotOff` 读 `on` 判停用

### 4. Comfyroll：`CR LoRA Stack` / `CR Random LoRA Stack` / `CR Apply LoRA Stack`
- 清单：定长槽位 `lora_name_1` / `lora_name_2` / `lora_name_3`
- 权重：`model_weight_N` / `clip_weight_N`
- 停用：配套 `switch_N` 控件，值为字符串 `"Off"`（另一个值是 `"On"`）；空槽用 `None`
- 采集结果：`mplWidgetSlotOff(node, "lora_name_N", …)` 去找同号 `switch_N`

### 5. ComfyUI-Lora-Manager：`Lora Loader (LoraManager)` 等 LORAS 节点
- 清单：类型为 `LORAS` 的自定义控件（通常名 `loras`），值有两种形态
  - `{ loras: { __value__: [ … ] } }`（新版）
  - `{ loras: [ … ] }`（旧版）
- 条目字段：`{ name, strength, clipStrength?, active?, locked? }`（`name` 可能不带扩展名）
- 停用：条目 `active`/`on` 为假（界面上没勾选那条，就不参与运行）
- 采集结果：`mplLoraStackEntries` 已能下钻 `__value__` 与 `loras` 对象；`mplLoraEntryFromObject` 认 `name`

### 6. 各种「`lora_name_N` 堆」：Easy-Use / efficiency / ZML / Inspire 等
- 清单：`lora_name_1…N` + 各自的权重控件（命名五花八门：`lora_wt_N`、`model_str_N`、`lora_weight_N`…）
- 停用：多数没有独立开关，靠「名字为空 / 选 None」或「整条堆没接进采样链」
- 采集结果：通用控件扫描按 `lora_name_N` 精确归到 `loras` 目录；权重控件名不影响识别

### 7. MA Loader 自己
- 清单：`node.loraData.loras[]` + `node.loraData.folders[].loras[]`
- 停用：行 `enabled === false`（`mplLoraEnabled`），或群组 `folder.ignored`

## 改动自检清单

1. `node --check web/ma_power_lora.js`
2. 抽函数做单元测试（脚手架见 `%TEMP%\wl_test.js` 生成脚本）：WeiLin 默认/全部扫描、rgthree `on:false`、Comfyroll `switch=Off`、LoraManager `active:false`
3. 有 WeiLin 节点的工作流：不勾「全部扫描」应只列生效项；勾上后 `temp_lora_str` 里的停用项也要出现
4. 有子图的工作流：确认序列化补扫（`walkNodes`）与实时扫描条目数一致
