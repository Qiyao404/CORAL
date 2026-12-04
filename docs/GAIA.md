# GAIA × CORAL 评测报告

> 生成于 2026-12-04T03:12:30.457Z · 官方 GAIA benchmark validation split（gaia-benchmark/GAIA）
> 任务范围：text-only 题（无附件）· 结果文件快照 85 题
> 运行配置：结果文件未记录运行配置；按版本历史推断：v2.4.0 发布（2026-11-06）之后、v2.5.0 发布（2026-11-19）之前的工作区。评测脚本固定设置：预算无上限（maxSteps=0 / maxTokens=0）、工作区 auto 无人值守、单题限时 25 分钟（脚本默认值）
> 评分：官方 normalization（lowercase/去冠词/去标点/空白归一/数值等价）后 exact match — 确定性评分，无 judge 模型
> 结果来源：data/gaia-results.backup-v25.json（不随仓库发布）

## 总分（accuracy）：**87.1%**（85 题，答对 74 题）

口径：以全部抽样题为分母，未正常完成（超时 / 出错）计为未答对。本次 85 题中正常完成 82 题、未完成 3 题（completed 82、timeout 3）。仅按正常完成的题计为 74/82 = 90.2%。

### 分层
- Level 1：37/41（90.2%）
- Level 2：25/26（96.2%）
- Level 3：12/18（66.7%）

### 逐题记录
| 题 | 层 | 状态 | 答对 |
|---|---|---|---|
| 8e867cd7-cff9-4e6c-867a-ff5ddc2550be | L1 | completed | 是 |
| 5d0080cb-90d7-4712-bc33-848150e917d3 | L1 | completed | 是 |
| a1e91b78-d3d8-4675-bb8d-62741b4b68a6 | L1 | completed | 是 |
| 46719c30-f4c3-4cad-be07-d5cb21eee6bb | L1 | completed | 是 |
| 4b6bb5f7-f634-410e-815d-e673ab7f8632 | L1 | completed | 是 |
| 2d83110e-a098-4ebb-9987-066c06fa42d0 | L1 | completed | 是 |
| 3627a8be-a77f-41bb-b807-7e1bd4c0ebdf | L2 | completed | 是 |
| dd3c7503-f62a-4bd0-9f67-1b63b94194cc | L2 | completed | 是 |
| f0f46385-fc03-4599-b5d3-f56496c3e69f | L2 | completed | 是 |
| e4e91f1c-1dcd-439e-9fdd-cb976f5293fd | L2 | completed | 是 |
| 8b3379c0-0981-4f5b-8407-6444610cb212 | L2 | completed | 是 |
| 0ff53813-3367-4f43-bcbd-3fd725c1bf4b | L2 | completed | 是 |
| 00d579ea-0889-4fd9-a771-2c8d79835c8d | L3 | completed | 是 |
| de9887f5-ead8-4727-876f-5a4078f8598c | L3 | completed | 是 |
| ec09fa32-d03f-4bf8-84b0-1f16922c3ae4 | L1 | completed | 是 |
| 27d5d136-8563-469e-92bf-fd103c28b57c | L1 | completed | 是 |
| b816bfce-3d80-4913-a07d-69b752ce6377 | L1 | completed | 是 |
| 42576abe-0deb-4869-8c63-225c2d75a95a | L1 | completed | 是 |
| 5188369a-3bbe-43d8-8b94-11558f909a08 | L1 | completed | 是 |
| 6f37996b-2ac7-44b0-8e68-6d28256631b4 | L1 | completed | 是 |
| a7feb290-76bb-4cb7-8800-7edaf7954f2f | L2 | completed | 是 |
| c61d22de-5f6c-4958-a7f6-5e9707bd3466 | L2 | completed | 是 |
| 04a04a9b-226c-43fd-b319-d5e89743676f | L2 | completed | 是 |
| 14569e28-c88c-43e4-8c32-097d35b9a67d | L2 | completed | 是 |
| 17b5a6a3-bc87-42e8-b0fb-6ab0781ef2cc | L2 | completed | 是 |
| 7619a514-5fa8-43ef-9143-83b66a43d7a4 | L2 | completed | 是 |
| 87c610df-bef7-4932-b950-1d83ef4e282b | L2 | completed | 是 |
| 56137764-b4e0-45b8-9c52-1866420c3df5 | L2 | completed | 是 |
| 33d8ea3b-6c6b-4ff1-803d-7e270dea8a57 | L2 | completed | 是 |
| e8cb5b03-41e0-4086-99e5-f6806cd97211 | L2 | completed | 是 |
| 983bba7c-c092-455f-b6c9-7857003d48fc | L3 | completed | 是 |
| 56db2318-640f-477a-a82f-bc93ad13e882 | L3 | completed | 是 |
| dc28cf18-6431-458b-83ef-64b3ce566c10 | L1 | completed | 是 |
| b415aba4-4b68-4fc6-9b89-2c812e55a3e1 | L1 | completed | 是 |
| 935e2cff-ae78-4218-b3f5-115589b19dae | L1 | completed | 是 |
| 4fc2f1ae-8625-45b5-ab34-ad4433bc21f8 | L1 | completed | 是 |
| c714ab3a-da30-4603-bacd-d008800188b9 | L1 | completed | 是 |
| cabe07ed-9eca-40ea-8ead-410ef5e83f91 | L1 | completed | 是 |
| ebbc1f13-d24d-40df-9068-adcf735b4240 | L3 | completed | 是 |
| e961a717-6b25-4175-8a68-874d28190ee4 | L3 | completed | 是 |
| 4b650a35-8529-4695-89ed-8dc7a500a498 | L1 | completed | 是 |
| c3a79cfe-8206-451f-aca8-3fec8ebe51d3 | L3 | completed | 是 |
| ad2b4d70-9314-4fe6-bfbe-894a45f6055f | L3 | completed | 是 |
| 872bfbb1-9ccf-49f6-8c5f-aa22818ccd66 | L3 | timeout | 否 |
| 8131e2c0-0083-4265-9ce7-78c2d568425d | L3 | completed | 否 |
| 3f57289b-8c60-48be-bd80-01f8099ca449 | L1 | completed | 是 |
| 840bfca7-4f7b-481a-8794-c560c340185d | L1 | completed | 是 |
| 5a0c1adf-205e-4841-a666-7c3ef95def9d | L1 | completed | 是 |
| 50ad0280-0819-4bd9-b275-5de32d3b5bcb | L1 | completed | 是 |
| 305ac316-eef6-4446-960a-92d80d542f82 | L1 | completed | 是 |
| d5141ca5-e7a0-469f-bf3e-e773507c86e2 | L2 | completed | 是 |
| 73c1b9fe-ee1d-4cf4-96ca-35c08f97b054 | L2 | completed | 是 |
| 853c8244-429e-46ca-89f2-addf40dfb2bd | L2 | completed | 是 |
| 9f41b083-683e-4dcf-9185-ccfeaa88fa45 | L2 | completed | 是 |
| 676e5e31-a554-4acc-9286-b60d90a92d26 | L3 | completed | 是 |
| 384d0dd8-e8a4-4cfe-963c-d37f256e7662 | L3 | completed | 否 |
| 72c06643-a2fa-4186-aa5c-9ec33ae9b445 | L3 | completed | 否 |
| 851e570a-e3de-4d84-bcfa-cc85578baa59 | L3 | timeout | 否 |
| 9e1fc53b-46ff-49a1-9d05-9e6faac34cc5 | L3 | completed | 是 |
| 0bdb7c40-671d-4ad1-9ce3-986b159c0ddc | L3 | completed | 是 |
| 624cbf11-6a41-4692-af9c-36b3e5ca3130 | L2 | completed | 是 |
| e1fc63a2-da7a-432f-be78-7c4a95598703 | L1 | completed | 否 |
| 2a649bb1-795f-4a01-b3be-9a01868dae73 | L2 | completed | 否 |
| 72e110e7-464c-453c-a309-90a95aed6538 | L1 | timeout | 否 |
| 3cef3a44-215e-4aed-8e3b-b1e3f08063b7 | L1 | completed | 否 |
| e142056d-56ab-4352-b091-b56054bd1359 | L1 | completed | 否 |
| a0068077-79f4-461a-adfe-75c1a4148545 | L1 | completed | 是 |
| bda648d7-d618-4883-88f4-3466eabd860e | L1 | completed | 是 |
| 7d4a7d1d-cac6-44a8-96e8-ea9584a70825 | L1 | completed | 是 |
| dc22a632-937f-4e6a-b72f-ba0ff3f5ff97 | L1 | completed | 是 |
| 05407167-39ec-4d3a-a234-73a9120c325d | L2 | completed | 是 |
| 50f58759-7bd6-406f-9b0d-5692beb2a926 | L3 | completed | 是 |
| 1dcc160f-c187-48c2-b68e-319bd4354f3d | L2 | completed | 是 |
| 3ff6b7a9-a5bd-4412-ad92-0cd0d45c0fee | L2 | completed | 是 |
| 114d5fd0-e2ae-4b6d-a65a-870da2d19c08 | L2 | completed | 是 |
| d0633230-7067-47a9-9dbf-ee11e0a2cdd6 | L1 | completed | 是 |
| 11af4e1a-5f45-467d-9aeb-46f4bb0bf034 | L1 | completed | 是 |
| 7673d772-ef80-4f0f-a602-1bf4485c9b43 | L1 | completed | 是 |
| 50ec8903-b81f-4257-9450-1085afd2c319 | L1 | completed | 是 |
| cf106601-ab4f-4af9-b045-5295fe67b37d | L1 | completed | 是 |
| 9d191bce-651d-4746-be2d-7ef8ecadb9c2 | L1 | completed | 是 |
| 0383a3ee-47a7-41a4-b493-519bdefe0488 | L1 | completed | 是 |
| 23dd907f-1261-4488-b21c-e9185af91d5e | L1 | completed | 是 |
| a0c07678-e491-4bbc-8f0b-07405144218f | L1 | completed | 是 |
| 5f982798-16b9-4051-ab57-cfc7ebdb2a91 | L3 | completed | 否 |

### 受控对比逐题记录（v2.8.0 相对 v2.7.1）
每格为"v2.7.1 / v2.8.0"。✓ = 答对，✗ = 答错；未正常完成（超时 / 出错）计为未答对。
其中 6 道题因实验期间网络中断按预案重跑，表中为重跑后的记录；步数取自各题的运行记录。

| 题 | 层 | 模型 | 答对（v2.7.1 / v2.8.0） | 步数 | 耗时（秒） | token（千） |
|---|---|---|---|---|---|---|
| a7feb290-76bb-4cb7-8800-7edaf7954f2f | L2 | GLM-5.3 | ✗（timeout） / ✗（timeout） | 31 / 31 | 1504 / 1505 | 1313 / 2918 |
| c3a79cfe-8206-451f-aca8-3fec8ebe51d3 | L3 | GLM-5.3 | ✓ / ✓ | 26 / 9 | 1163 / 456 | 899 / 207 |
| 7a4a336d-dcfa-45a0-b014-824c7619e8de | L2 | GLM-5.3 | ✗（timeout） / ✗ | 85 / 108 | 1504 / 1306 | 9513 / 10767 |
| e142056d-56ab-4352-b091-b56054bd1359 | L1 | GLM-5.3 | ✗ / ✗ | 3 / 2 | 546 / 556 | 87 / 76 |
| 305ac316-eef6-4446-960a-92d80d542f82 | L1 | GLM-5.3 | ✓ / ✓ | 12 / 10 | 225 / 160 | 486 / 307 |
| ad2b4d70-9314-4fe6-bfbe-894a45f6055f | L3 | GLM-5.3 | ✗（timeout） / ✓ | 216 / 79 | 1502 / 587 | 47641 / 4516 |
| 544b7f0c-173a-4377-8d56-57b36eb26ddf | L2 | GLM-5.3 | ✓ / ✓ | 30 / 23 | 281 / 241 | 1423 / 824 |
| 0e9e85b8-52b9-4de4-b402-5f635ab9631f | L2 | GLM-5.3 | ✗（timeout） / ✗（timeout） | 29 / 41 | 1505 / 1505 | 890 / 2289 |
| d700d50d-c707-4dca-90dc-4528cddd0c80 | L2 | GLM-5.3 | ✓ / ✓ | 12 / 9 | 215 / 346 | 272 / 238 |
| 72c06643-a2fa-4186-aa5c-9ec33ae9b445 | L3 | GLM-5.3 | ✗（timeout） / ✗ | 32 / 7 | 1504 / 747 | 1317 / 274 |
| cabe07ed-9eca-40ea-8ead-410ef5e83f91 | L1 | GLM-5.3 | ✗（timeout） / ✓ | 46 / 16 | 1505 / 140 | 2884 / 640 |
| 935e2cff-ae78-4218-b3f5-115589b19dae | L1 | GLM-5.3 | ✓ / ✓ | 18 / 15 | 722 / 802 | 563 / 413 |
| 6f37996b-2ac7-44b0-8e68-6d28256631b4 | L1 | GLM-5.3 | ✗ / ✓ | 6 / 5 | 50 / 50 | 79 / 70 |
| 42576abe-0deb-4869-8c63-225c2d75a95a | L1 | GLM-5.3 | ✓ / ✓ | 5 / 6 | 60 / 95 | 67 / 88 |
| 72e110e7-464c-453c-a309-90a95aed6538 | L1 | GLM-5.3 | ✗（timeout） / ✗（timeout） | 32 / 46 | 1504 / 1505 | 1063 / 3199 |
| b415aba4-4b68-4fc6-9b89-2c812e55a3e1 | L1 | GLM-5.3 | ✓ / ✓ | 33 / 51 | 642 / 431 | 2138 / 1690 |
| d5141ca5-e7a0-469f-bf3e-e773507c86e2 | L2 | GLM-5.3 | ✓ / ✓ | 24 / 19 | 576 / 692 | 1252 / 1220 |
| 50f58759-7bd6-406f-9b0d-5692beb2a926 | L3 | GLM-5.3 | ✗ / ✓ | 13 / 28 | 972 / 672 | 367 / 987 |
| d1af70ea-a9a4-421a-b9cc-94b5e02f1788 | L2 | GLM-5.3 | ✓ / ✓ | 22 / 15 | 546 / 1032 | 867 / 723 |
| 05407167-39ec-4d3a-a234-73a9120c325d | L2 | DeepSeek | ✗ / ✗ | 45 / 37 | 155 / 225 | 2243 / 2647 |

合计 20 对：v2.7.1 答对 9，v2.8.0 答对 13；未正常完成 7 / 3。其中 19 对两组全程使用同一模型（GLM-5.3）：答对 9 / 13，总 token 73.1M / 31.4M；其余 1 对两组同时改用另一模型。

### 复现
跑评测：`HF_TOKEN=<token> npx tsx scripts/gaia-eval.mts --n 30`（断点续跑：data/gaia-results.json）
只重新生成报告、不跑评测：`npx tsx scripts/gaia-eval.mts --report-only <结果文件> [--with-verdicts] [--comparison <对比逐题记录.json>] [--run-config "<运行配置说明>"]`（公开报告只收录题号 / 层级 / 完成状态 / 是否答对；题面、模型预测与标准答案不随仓库发布）
