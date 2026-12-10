#!/usr/bin/env python3
"""Unit tests for skills/tea-archive/scripts/check_notes.py (Python stdlib only)."""

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unicodedata
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = REPO_ROOT / "skills" / "tea-archive" / "scripts" / "check_notes.py"


def load_module():
    spec = importlib.util.spec_from_file_location("check_notes", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CN = load_module()

STANDARD_SECTIONS = """## 参考截图

![[screenshots/{shot}]]

## UI 示意

<div style="padding:8px;">
  <span>{title}</span>
</div>

## 页面功能

- {feature}

## 页面跳转

- {jump}
"""


def run_validate(
    project: Path,
    limit: int = 3000,
    credentials: Path | None = None,
    run_dir: Path | None = None,
) -> tuple[int, str, str]:
    stdout = io.StringIO()
    stderr = io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        rc = CN.validate_project(project, limit, credentials, run_dir)
    return rc, stdout.getvalue(), stderr.getvalue()


def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-B", str(SCRIPT_PATH), *args],
        capture_output=True,
        text=True,
    )


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def write_png(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\x89PNG\r\n\x1a\n")


def make_page(
    title: str,
    route: str | None = None,
    status: str | None = None,
    tags: list[str] | str | None = None,
    back_action: str | None = None,
    aliases: list[str] | str | None = None,
    unexplored: list[str] | str | None = None,
    updated_at: str | None = "2026-11-30",
    source_run: str | None = "runs/2026-11-30-a3f27c91bd",
    extra_yaml: str = "",
    shot: str = "page.png",
    feature: str = "查看详情",
    jump: str = "暂无跳转",
    include_sections: bool = True,
) -> str:
    fm_lines: list[str] = []
    if route is not None:
        fm_lines.append(f"route: {route}")
    if status is not None:
        fm_lines.append(f"status: {status}")
    if updated_at is not None:
        fm_lines.append(f"updated_at: {updated_at}")
    if source_run is not None:
        fm_lines.append(f"source_run: {source_run}")
    if back_action is not None:
        fm_lines.append(f"back_action: {back_action}")
    if isinstance(aliases, str):
        fm_lines.append(f"aliases: {aliases}")
    elif isinstance(aliases, list):
        fm_lines.append("aliases: [" + ", ".join(aliases) + "]")
    if isinstance(tags, str):
        fm_lines.append(f"tags: {tags}")
    elif isinstance(tags, list):
        fm_lines.append("tags: [" + ", ".join(tags) + "]")
    if isinstance(unexplored, str):
        fm_lines.append(f"unexplored: {unexplored}")
    elif isinstance(unexplored, list):
        fm_lines.append("unexplored: [" + ", ".join(unexplored) + "]")
    if extra_yaml.strip():
        fm_lines.extend(extra_yaml.strip().splitlines())

    if include_sections:
        body = STANDARD_SECTIONS.format(shot=shot, title=title, feature=feature, jump=jump)
    else:
        body = f"{feature}\n"
    if not fm_lines:
        return f"# {title}\n\n{body}"
    fm = "\n".join(fm_lines)
    return f"---\n{fm}\n---\n\n# {title}\n\n{body}"


def make_feature(
    title: str,
    status: str | None = None,
    tags: list[str] | str | None = None,
    updated_at: str | None = "2026-11-30",
    source_run: str | None = "runs/2026-11-30-a3f27c91bd",
    extra_yaml: str = "",
    body: str = "功能说明。",
) -> str:
    fm_lines: list[str] = []
    if status is not None:
        fm_lines.append(f"status: {status}")
    if updated_at is not None:
        fm_lines.append(f"updated_at: {updated_at}")
    if source_run is not None:
        fm_lines.append(f"source_run: {source_run}")
    if isinstance(tags, str):
        fm_lines.append(f"tags: {tags}")
    elif isinstance(tags, list):
        fm_lines.append("tags: [" + ", ".join(tags) + "]")
    if extra_yaml.strip():
        fm_lines.extend(extra_yaml.strip().splitlines())
    if not fm_lines:
        return f"# {title}\n\n{body}\n"
    fm = "\n".join(fm_lines)
    return f"---\n{fm}\n---\n\n# {title}\n\n{body}\n"


def build_valid_model2_project(root: Path) -> Path:
    proj = root / "projects" / "示例应用-android"
    res = run_cli("--init", str(proj), "--name", "示例应用", "--app-id", "com.example.app")
    assert res.returncode == 0, res.stderr

    for img in [
        "login.png",
        "home.png",
        "discover.png",
        "rec.png",
        "detail.png",
        "square.png",
        "hot.png",
        "me.png",
        "drawer.png",
        "settings.png",
        "security.png",
        "search.png",
        "modal.png",
        "filter.png",
    ]:
        write_png(proj / "screenshots" / img)

    write_text(
        proj / "index.md",
        "---\nname: 示例应用\napp_id: com.example.app\n---\n\n"
        "# 示例应用\n\n用于浏览内容。\n\n## 入口页\n\n- [[pages/启动与登录]]\n- [[pages/主页]]\n",
    )
    write_text(
        proj / "pages/启动与登录.md",
        make_page("启动与登录", shot="login.png", jump="[[pages/主页]]：点击登录。"),
    )
    write_text(
        proj / "pages/主页.md",
        make_page(
            "主页",
            route="layout",
            shot="home.png",
            jump=(
                "[[pages/主页/发现]]：点击发现。\n"
                "- [[pages/主页/广场]]：点击广场。\n"
                "- [[pages/主页/我的]]：点击我的。\n"
                "- [[pages/搜索页]]：点击顶栏搜索。\n"
                "- [[pages/全局弹窗]]：触发活动弹窗。"
            ),
        ),
    )
    write_text(
        proj / "pages/主页/发现.md",
        make_page(
            "发现",
            route="branch",
            tags=["feed"],
            shot="discover.png",
            feature="浏览列表；高级筛选见 [[features/筛选面板]]。",
            jump="[[pages/主页/发现/推荐]]：点击推荐卡片。",
        ),
    )
    write_text(
        proj / "pages/主页/发现/推荐.md",
        make_page(
            "推荐",
            shot="rec.png",
            jump="[[pages/主页/发现/推荐/详情]]：点击推荐内容。",
        ),
    )
    write_text(
        proj / "pages/主页/发现/推荐/详情.md",
        make_page(
            "详情",
            back_action="点击返回",
            shot="detail.png",
        ),
    )
    write_text(
        proj / "pages/主页/广场.md",
        make_page(
            "广场",
            route="layout",
            shot="square.png",
            jump="[[pages/主页/广场/热门]]：切热门。\n- [[pages/主页/广场/关注]]：切关注。",
        ),
    )
    write_text(
        proj / "pages/主页/广场/热门.md",
        make_page("热门", route="branch", shot="hot.png"),
    )
    write_text(
        proj / "pages/主页/广场/关注.md",
        make_page("关注", route="branch", status="stub", include_sections=False),
    )
    write_text(
        proj / "pages/主页/我的.md",
        make_page(
            "我的",
            route="branch",
            aliases=["我的"],
            shot="me.png",
            jump="[[pages/主页/我的/侧边菜单]]：点击菜单。\n- [[pages/主页/我的/设置]]：点击设置。",
        ),
    )
    write_text(
        proj / "pages/主页/我的/侧边菜单.md",
        make_page(
            "侧边菜单",
            route="modal",
            tags=["drawer", "webview"],
            back_action="点击遮罩返回",
            unexplored=["主题切换"],
            shot="drawer.png",
            jump="[[pages/主页/我的/设置]]：点击设置。",
        ),
    )
    write_text(
        proj / "pages/主页/我的/设置.md",
        make_page(
            "设置",
            back_action="点击返回",
            shot="settings.png",
            feature="管理设置；换头像见 [[features/换头像]]。",
            jump="[[pages/主页/我的/设置/账号安全]]：点击账号安全。",
        ),
    )
    write_text(
        proj / "pages/主页/我的/设置/账号安全.md",
        make_page(
            "账号安全",
            back_action="点击返回",
            shot="security.png",
            jump="[[pages/授权登录页]]：点击第三方绑定。",
        ),
    )
    write_text(
        proj / "pages/搜索页.md",
        make_page("搜索页", shot="search.png", jump="[[pages/全局弹窗]]：触发帮助浮层。"),
    )
    write_text(
        proj / "pages/全局弹窗.md",
        make_page("全局弹窗", route="modal", back_action="点击关闭", shot="modal.png"),
    )
    write_text(
        proj / "pages/授权登录页.md",
        make_page(
            "授权登录页",
            route="external",
            back_action="点击系统返回回到应用",
            feature="跳转外部 OAuth 授权。",
            include_sections=False,
        ),
    )
    write_text(
        proj / "features/筛选面板.md",
        make_feature(
            "筛选面板",
            extra_yaml="kind: panel\ntrigger: 点击发现页筛选按钮\ndismiss: 点击遮罩关闭",
            body=(
                "从发现页顶部展开。\n\n"
                "## 参考截图\n\n![[screenshots/filter.png]]\n\n"
                "## UI 示意\n\n<div>\n  <span>筛选</span>\n</div>"
            ),
        ),
    )
    write_text(
        proj / "features/换头像.md",
        make_feature("换头像", tags="flow", extra_yaml="kind: section", body="在设置页点击头像更换。"),
    )
    write_text(
        proj / "notes/general.md",
        "# 操作笔记\n\n操作提示：见 [[pages/主页/我的/设置#页面功能]]。\n",
    )
    return proj


class FrontmatterTests(unittest.TestCase):
    def test_valid_frontmatter_scalars_lists_anchors_comments_and_nulls(self):
        lines = [
            "---",
            'parent: "[[pages/主页#入口|首页]]" # 保留引号内井号',
            "route: layout",
            "route_null: null",
            "route_tilde: ~",
            "route_blank:",
            "route_list: [layout]",
            "back_action: '点击返回'",
            "aliases: [我的, \"个人中心\", 'Me']",
            "tags:",
            "  - drawer # 行尾注释",
            "  - 'webview'",
            "empty_null: null",
            "empty_tilde: ~",
            "---",
            "# 正文",
        ]
        fm, body_idx, errs = CN.parse_frontmatter(lines, Path("pages/a.md"))
        self.assertEqual(errs, [])
        self.assertEqual(body_idx, 15)
        self.assertEqual(fm["parent"], "[[pages/主页#入口|首页]]")
        self.assertEqual(fm["route"], "layout")
        self.assertEqual(fm["route_null"], "")
        self.assertEqual(fm["route_tilde"], "")
        self.assertIsNone(fm["route_blank"])
        self.assertEqual(fm["route_list"], ["layout"])
        self.assertEqual(fm["back_action"], "点击返回")
        self.assertEqual(fm["aliases"], ["我的", "个人中心", "Me"])
        self.assertEqual(fm["tags"], ["drawer", "webview"])
        self.assertEqual(fm["empty_null"], "")
        self.assertEqual(fm["empty_tilde"], "")

    def test_invalid_frontmatter_reports_line_numbers(self):
        cases = [
            (["---", "status: stub", "# 未闭合"], "缺少结束行"),
            (["---", "\tstatus: stub", "---"], "不能使用 Tab"),
            (["---", "- orphan", "---"], "缺少所属的键"),
            (["---", "aliases: scalar", "  - item", "---"], "既写了标量又写了列表项"),
            (["---", "aliases: [a, b", "---"], "缺少闭合方括号"),
            (["---", 'aliases: ["unclosed]', "---"], "引号未闭合"),
            (["---", "not a pair", "---"], "无效的 YAML 键值对"),
        ]
        for lines, expected in cases:
            with self.subTest(expected=expected):
                _, _, errs = CN.parse_frontmatter(lines, Path("pages/bad.md"))
                self.assertTrue(errs, f"expected errors for {lines}")
                self.assertTrue(
                    any(expected in msg for _, msg in errs),
                    f"expected {expected!r} in {errs}",
                )

    def test_unquoted_apostrophes_escaped_single_quotes_and_credentials_hashes(self):
        lines = [
            "---",
            "aliases: [What's New, User's Profile, 'it''s, ok', \"a, \\\"b\\\"\"] # trailing comment",
            "back_action: Tap What's New # comment after apostrophe",
            "note: 'it''s # inside single quotes' # real comment",
            "tags:",
            "  - What's_New # item comment",
            "---",
            "# 正文",
        ]
        fm, _, errs = CN.parse_frontmatter(lines, Path("pages/apostrophe.md"))
        self.assertEqual(errs, [])
        self.assertEqual(fm["aliases"], ["What's New", "User's Profile", "it's, ok", 'a, "b"'])
        self.assertEqual(fm["back_action"], "Tap What's New")
        self.assertEqual(fm["note"], "it's # inside single quotes")
        self.assertEqual(fm["tags"], ["What's_New"])

        with tempfile.TemporaryDirectory() as td:
            cred = Path(td) / "credentials.yaml"
            write_text(
                cred,
                "svc:\n"
                '  token: "a # b" # env\n'
                "  user's_secret: 'it''s#secret' # trailing\n"
                "  list:\n"
                '    - "foo # bar" # note\n'
                "    - What's_Secret # list comment\n",
            )
            values = CN.parse_credentials_values(cred)
            self.assertIn("a # b", values)
            self.assertIn("it's#secret", values)
            self.assertIn("foo # bar", values)
            self.assertIn("What's_Secret", values)
            self.assertNotIn("env", values)
            self.assertNotIn("trailing", values)
            self.assertNotIn("note", values)
            self.assertNotIn("list comment", values)


class InitAndBaselineProjectTests(unittest.TestCase):
    def test_init_creates_expected_layout_and_graph_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = Path(tmp) / "projects" / "demo-android"
            res = run_cli("--init", str(proj), "--name", "DemoApp", "--app-id", "com.demo.app")
            self.assertEqual(res.returncode, 0, res.stderr)
            for sub in ("pages", "features", "screenshots", "notes", ".obsidian"):
                self.assertTrue((proj / sub).is_dir())
            idx_text = (proj / "index.md").read_text(encoding="utf-8")
            self.assertIn("name: DemoApp", idx_text)
            self.assertIn("app_id: com.demo.app", idx_text)
            self.assertIn("## 入口页", idx_text)
            self.assertTrue((proj / "notes" / "general.md").is_file())

            graph = json.loads((proj / ".obsidian" / "graph.json").read_text(encoding="utf-8"))
            self.assertEqual(graph["search"], r"-path:/^notes\//")
            self.assertTrue(graph["showArrow"])
            expected_groups = [
                {"query": "[status:broken]", "color": {"a": 1, "rgb": 15680580}},
                {"query": "[status:stub]", "color": {"a": 1, "rgb": 9741240}},
                {"query": r"path:/^index\.md$/", "color": {"a": 1, "rgb": 2278750}},
                {"query": r"path:/^features\// [kind:panel]", "color": {"a": 1, "rgb": 11032055}},
                {"query": r"path:/^features\// [kind:section]", "color": {"a": 1, "rgb": 4376765}},
                {"query": r"path:/^features\// [kind:overlay]", "color": {"a": 1, "rgb": 15763638}},
                {"query": r"path:/^features\//", "color": {"a": 1, "rgb": 11032055}},
                {"query": r"path:/^pages\// [route:external]", "color": {"a": 1, "rgb": 14753096}},
                {"query": r"path:/^pages\// [route:modal]", "color": {"a": 1, "rgb": 16096779}},
                {"query": r"path:/^pages\// [route:layout]", "color": {"a": 1, "rgb": 2450411}},
                {"query": r"path:/^pages\// [route:branch]", "color": {"a": 1, "rgb": 440020}},
                {"query": r"path:/^pages\//", "color": {"a": 1, "rgb": 6333946}},
            ]
            self.assertEqual(graph["colorGroups"], expected_groups)
            self.assertEqual(CN.DEFAULT_GRAPH_JSON["colorGroups"], expected_groups)

            # Empty --name / --app-id fails with exit code 2
            bad = run_cli("--init", str(Path(tmp) / "bad-android"), "--name", "", "--app-id", "com.x")
            self.assertEqual(bad.returncode, 2)

            # Re-running --init does not overwrite customized index.md or graph.json
            (proj / "index.md").write_text("---\nname: Custom\napp_id: com.demo.app\n---\n", encoding="utf-8")
            (proj / ".obsidian" / "graph.json").write_text('{"custom": true}\n', encoding="utf-8")
            rerun = run_cli("--init", str(proj), "--name", "Other", "--app-id", "com.other")
            self.assertEqual(rerun.returncode, 0, rerun.stderr)
            self.assertIn("Custom", (proj / "index.md").read_text(encoding="utf-8"))
            self.assertEqual((proj / ".obsidian" / "graph.json").read_text(encoding="utf-8"), '{"custom": true}\n')

    def test_init_rejects_target_inside_skill_directory(self):
        skill_dir = SCRIPT_PATH.parent.parent
        bad_proj = skill_dir / "projects" / "__should_not_exist__"
        res = run_cli("--init", str(bad_proj), "--name", "Demo", "--app-id", "com.demo")
        self.assertEqual(res.returncode, 2)
        self.assertIn("禁止在 Skill 目录内初始化项目", res.stderr)
        self.assertFalse((skill_dir / "projects").exists())

    def test_init_escapes_yaml_special_characters_in_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = Path(tmp) / "projects" / "special-ios"
            res = run_cli("--init", str(proj), "--name", "Game: Pro #1", "--app-id", "com.game.pro")
            self.assertEqual(res.returncode, 0, res.stderr)
            idx_lines = (proj / "index.md").read_text(encoding="utf-8").split("\n")
            fm, _, errs = CN.parse_frontmatter(idx_lines, Path("index.md"))
            self.assertEqual(errs, [])
            self.assertEqual(fm.get("name"), "Game: Pro #1")
            val_res = run_cli(str(proj))
            self.assertEqual(val_res.returncode, 0, val_res.stderr)

    def test_valid_model2_multi_depth_project_passes_with_zero_errors_and_warnings(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            res = run_cli(str(proj))
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("0 个错误，0 个警告", res.stdout)

    def test_skill_directory_guard_skips_app_rules_but_validates_yaml(self):
        with tempfile.TemporaryDirectory() as tmp:
            skill_dir = Path(tmp) / "skill"
            write_text(skill_dir / "SKILL.md", "---\nname: tea\ndescription: demo\n---\n\n# Tea\n")
            write_text(
                skill_dir / "references/app-map.md",
                "# App Map\n\n```markdown\n---\nroute: layout\n---\n[[pages/不存在]]\n<div>\n\n```\n",
            )
            rc, out, err = run_validate(skill_dir)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

            write_text(skill_dir / "SKILL.md", "---\n\tname: tea\n---\n")
            rc, _, err = run_validate(skill_dir)
            self.assertEqual(rc, 1)
            self.assertIn("不能使用 Tab", err)


class ValidationRulesTests(unittest.TestCase):
    def test_index_validation_missing_header_and_empty_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            (proj / "index.md").unlink()
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("缺少项目入口文件 index.md", err)

            write_text(proj / "index.md", "# 无头示例\n")
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("index.md 必须包含 YAML 头部（至少包含 name 与 app_id）", err)

            write_text(proj / "index.md", "---\nname: 示例\napp_id: ''\n---\n# 示例\n")
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("name 与 app_id 均不能为空", err)

            write_text(proj / "index.md", "---\nname: [Demo]\napp_id: com.example.app\n---\n# 示例\n")
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("标量字符串", err)

            write_text(proj / "index.md", "---\nname: 示例\napp_id: [com.demo]\n---\n# 示例\n")
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("标量字符串", err)

    def test_directory_invariants_and_dot_entry_skipping(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Non-empty pages/<...>/<X>/ missing <X>.md -> Error
            (proj / "pages/主页/发现/推荐.md").unlink()
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("pages/主页/发现/推荐", err)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Non-empty dir with non-.md non-hidden file -> Error
            write_text(proj / "pages/杂项/note.txt", "misc")
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("pages/杂项", err)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Non-empty subPages/ -> Error with subPages migration hint
            write_text(proj / "pages/主页/subPages/旧子页.md", make_page("旧子页", shot="home.png"))
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("subPages", err)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Empty subPages/ -> Warning with subPages hint (rc == 0)
            (proj / "pages/主页/subPages").mkdir(parents=True, exist_ok=True)
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("subPages", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Empty pages dir and dot-file-only dir -> Warning (rc == 0)
            (proj / "pages/空目录").mkdir(parents=True, exist_ok=True)
            write_text(proj / "pages/仅点文件/.DS_Store", "junk")
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("pages/空目录", out)
            self.assertIn("pages/仅点文件", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Duplicate <X>/<X>.md -> Warning (rc == 0)
            write_text(proj / "pages/主页/发现/发现.md", make_page("发现副本", shot="discover.png"))
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("pages/主页/发现/发现.md", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Dot-entries skipped completely
            write_text(proj / "pages/.hidden/ignored.md", "---\n\tbad: yaml\n---\n")
            write_text(proj / "pages/主页/.DS_Store", "junk")
            write_text(proj / "pages/主页/._发现.md", "---\n\tbad: yaml\n---\n")
            write_text(proj / "features/.hidden/ignored.md", "# ignored\n")
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # Nested features/ subdir and empty subdir -> Error
            write_text(proj / "features/子目录/功能.md", make_feature("功能"))
            (proj / "features/空子目录").mkdir(parents=True, exist_ok=True)
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("features/子目录", err)
            self.assertIn("features/空子目录", err)

    def test_route_back_action_parent_tags_and_status_rules(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # route: blank / null / ~ and status: null / ~ are valid on pages/
            write_text(proj / "pages/空路由1.md", make_page("空路由1", route="", status="null", shot="search.png", jump="[[pages/主页]]：进入主页。"))
            write_text(proj / "pages/空路由2.md", make_page("空路由2", route="null", status="~", shot="search.png", jump="[[pages/主页]]：进入主页。"))
            write_text(proj / "pages/空路由3.md", make_page("空路由3", route="~", shot="search.png", jump="[[pages/主页]]：进入主页。"))
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8")
                + "- [[pages/空路由1]]\n- [[pages/空路由2]]\n- [[pages/空路由3]]\n",
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

        for bad_route in ["page", "Layout", "unknown", "[layout]"]:
            with self.subTest(bad_route=bad_route):
                with tempfile.TemporaryDirectory() as tmp:
                    proj = build_valid_model2_project(Path(tmp))
                    write_text(proj / "pages/搜索页.md", make_page("搜索页", route=bad_route, shot="search.png"))
                    rc, _, err = run_validate(proj)
                    self.assertEqual(rc, 1)
                    self.assertIn("route", err)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            # route: forbidden outside pages/, back_action: forbidden in features/
            write_text(proj / "features/换头像.md", make_feature("换头像", extra_yaml="route: modal"))
            write_text(proj / "features/筛选面板.md", make_feature("筛选面板", extra_yaml="back_action:"))
            write_text(proj / "notes/general.md", "---\nroute: page\n---\n# 操作笔记\n")
            write_text(
                proj / "index.md",
                "---\nname: 示例\napp_id: com.example.app\nroute: layout\n---\n# 示例\n",
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("features/换头像.md", err)
            self.assertIn("features/筛选面板.md", err)
            self.assertIn("notes/general.md", err)
            self.assertIn("index.md", err)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            # Feature kind/trigger/dismiss rules, Feature -> Page ban, and orphan_features warning
            write_text(
                proj / "pages/登录页.md",
                make_page(
                    "登录页",
                    extra_yaml="kind: panel\ntrigger: x\ndismiss: y",
                    shot="login.png",
                ),
            )
            write_text(
                proj / "features/坏特征.md",
                make_feature(
                    "坏特征",
                    extra_yaml='kind: ""\ntrigger: [a]\ndismiss: ""',
                    body="跳到 [[pages/主页]]。",
                ),
            )
            write_text(
                proj / "features/无效类型.md",
                make_feature("无效类型", extra_yaml="kind: flow"),
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("kind 字段仅允许写在 features/ 文档中", err)
            self.assertIn("trigger 字段仅允许写在 features/ 文档中", err)
            self.assertIn("dismiss 字段仅允许写在 features/ 文档中", err)
            self.assertIn("kind 不能为空字符串", err)
            self.assertIn("trigger 字段必须为标量字符串", err)
            self.assertIn("dismiss 不能为空字符串", err)
            self.assertIn("不支持的 feature kind `flow`", err)
            self.assertIn("features/ 不允许反向链接到 pages/", err)
            self.assertIn("孤儿功能", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            # Bare omitted kind:/trigger:/dismiss: on feature is permitted
            write_text(
                proj / "features/筛选面板.md",
                make_feature(
                    "筛选面板",
                    extra_yaml="kind:\ntrigger:\ndismiss:",
                    body="简化筛选。\n\n## 参考截图\n\n![[screenshots/filter.png]]\n\n## UI 示意\n\n<div>ok</div>",
                ),
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            # Deprecated parent: anywhere (including mutual references) -> Error, no cycle check
            write_text(proj / "pages/A.md", make_page("A", extra_yaml='parent: "[[pages/B]]"', shot="search.png"))
            write_text(proj / "pages/B.md", make_page("B", extra_yaml='parent: "[[pages/A]]"', shot="search.png"))
            write_text(proj / "features/换头像.md", make_feature("换头像", extra_yaml='parent: "[[pages/主页]]"'))
            write_text(proj / "notes/general.md", '---\nparent: "[[pages/主页]]"\n---\n# 操作笔记\n')
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("parent", err)
            self.assertNotIn("环形归属", err)

        # branch parent checks
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "pages/顶层分支.md", make_page("顶层分支", route="branch", shot="search.png"))
            write_text(proj / "pages/搜索页/子分支.md", make_page("子分支", route="branch", shot="search.png"))
            write_text(proj / "pages/全局弹窗/子分支.md", make_page("子分支2", route="branch", shot="modal.png"))
            write_text(proj / "pages/主页/发现/子分支.md", make_page("子分支3", route="branch", shot="discover.png"))
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            for p in [
                "pages/顶层分支.md",
                "pages/搜索页/子分支.md",
                "pages/全局弹窗/子分支.md",
                "pages/主页/发现/子分支.md",
            ]:
                self.assertIn(p, err)

        # layout child checks
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "pages/空布局.md", make_page("空布局", route="layout", shot="home.png"))
            write_text(proj / "pages/仅普通子布局.md", make_page("仅普通子布局", route="layout", shot="home.png"))
            write_text(proj / "pages/仅普通子布局/子页.md", make_page("子页", shot="home.png"))
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("pages/空布局.md", out)
            self.assertIn("pages/仅普通子布局.md", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            # stub layout with 0 children -> 0 warnings; layout with only nested layout child -> 0 warnings
            write_text(proj / "pages/骨架布局.md", make_page("骨架布局", route="layout", status="stub", include_sections=False))
            write_text(proj / "pages/外层布局.md", make_page("外层布局", route="layout", shot="home.png", jump="[[pages/外层布局/内层布局]]"))
            write_text(proj / "pages/外层布局/内层布局.md", make_page("内层布局", route="layout", status="stub", include_sections=False))
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8")
                + "- [[pages/骨架布局]]\n- [[pages/外层布局]]\n",
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

        # Top-level back_action checks
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "pages/搜索页.md", make_page("搜索页", back_action="点击返回", shot="search.png"))
            write_text(proj / "pages/主页.md", make_page("主页", route="layout", back_action="点击退出", shot="home.png"))
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("pages/搜索页.md", out)
            self.assertIn("pages/主页.md", out)

        # Invalid status (unknown & list) and tags (# & whitespace)
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "pages/搜索页.md",
                make_page("搜索页", status="weird", tags=['"#bad"', '"has space"', "ok"], shot="search.png"),
            )
            write_text(
                proj / "features/换头像.md",
                make_feature("换头像", status="[stub]"),
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("不支持的 status", err)
            self.assertIn("status 不能是列表", err)
            self.assertIn("`#bad`", err)
            self.assertIn("`has space`", err)

    def test_wikilink_rules_without_directory_shorthand_and_code_escaping(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "pages/搜索页.md",
                "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n\n# 搜索页\n\n"
                "| 入口 | 目标 |\n|---|---|\n| 首页 | [[pages/主页\\|首页]] |\n\n"
                "参考 `[[不存在/忽略行内代码]]`、``[[不存在/双反引号 ` 内]]`` "
                "和同页 [[#页面功能]]、跨页 [[pages/主页#页面跳转]]。\n\n"
                "```markdown\n[[不存在/忽略围栏]]\n```\n\n"
                + STANDARD_SECTIONS.format(shot="search.png", title="搜索页", feature="f", jump="[[pages/主页]]：点击进入首页。"),
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

            write_text(proj / "pages/无宿主/无宿主.md", make_page("无宿主", shot="search.png"))
            write_text(
                proj / "pages/搜索页.md",
                "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n\n# 搜索页\n\n"
                "- 空链接 [[]]\n"
                "- 短链 [[设置]]\n"
                "- 缺失同级父文件 [[pages/无宿主]]\n"
                "- 断链 [[pages/不存在]]\n"
                "- 同页缺标题 [[#不存在的标题]]\n"
                "- 跨页缺标题 [[pages/主页#假标题]]\n"
                "- 错误截图目录 ![[home.png]]\n"
                "- 缺失截图 ![[screenshots/missing.png]]\n\n"
                + STANDARD_SECTIONS.format(shot="search.png", title="搜索页", feature="f", jump="[[pages/主页]]：点击进入首页。"),
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            for needle in [
                "空的 Wikilink",
                "不能简写为 [[设置]]",
                "断链 [[pages/无宿主]]：目标文件 pages/无宿主.md 不存在",
                "断链 [[pages/不存在]]",
                "本页不存在标题 #不存在的标题",
                "指向的标题 #假标题",
                "图片嵌入必须使用项目内完整路径",
                "找不到嵌入的图片文件：screenshots/missing.png",
            ]:
                self.assertIn(needle, err)

    def test_body_html_external_exemption_screenshots_and_note_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # external with ## UI 示意 plain text (no <div>), no 4 sections, 0 screenshots -> 0 errors 0 warnings
            write_text(
                proj / "pages/授权登录页.md",
                "---\nroute: external\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\nback_action: 点击系统返回\n---\n\n# 授权登录页\n\n## UI 示意\n\n仅文字描述。\n",
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

            # external with 4 screenshots -> Warning
            write_text(
                proj / "pages/授权登录页.md",
                "---\nroute: external\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n\n# 授权登录页\n\n"
                "![[screenshots/search.png]]\n![[screenshots/home.png]]\n"
                "![[screenshots/me.png]]\n![[screenshots/modal.png]]\n",
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("pages/授权登录页.md", out)

            # external with HTML errors / broken link / missing screenshot -> Error
            write_text(
                proj / "pages/授权登录页.md",
                "---\nroute: external\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n\n# 授权登录页\n\n"
                "[[pages/不存在]]\n"
                "![[screenshots/missing.png]]\n"
                "```html\n<div>fenced</div>\n```\n\n<div>\n\n[[pages/主页]]\n",
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            for needle in [
                "断链 [[pages/不存在]]",
                "找不到嵌入的图片文件：screenshots/missing.png",
                "严禁使用代码围栏",
                "内部严禁留空行",
                "HTML 块内部不会渲染 Wikilink",
                "HTML 示意图 <div> 标签未闭合",
            ]:
                self.assertIn(needle, err)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # >3 screenshots warning on nested page points to {node_id}/ or features/ (no subPages/)
            write_text(
                proj / "pages/主页/发现/推荐.md",
                "---\ntags: gallery\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n# 推荐\n\n"
                "## 参考截图\n\n"
                "![[screenshots/rec.png]]\n![[screenshots/home.png]]\n"
                "![[screenshots/me.png]]\n![[screenshots/modal.png]]\n\n"
                "## UI 示意\n\n<div>ok</div>\n\n## 页面功能\n\n- f\n\n## 页面跳转\n\n- [[pages/主页/发现/推荐/详情]]\n",
            )
            write_text(
                proj / "features/多图功能.md",
                "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n# 多图功能\n\n"
                "![[screenshots/search.png]]\n![[screenshots/home.png]]\n"
                "![[screenshots/me.png]]\n![[screenshots/modal.png]]\n\n"
                "## UI 示意\n\n<div>f</div>\n",
            )
            write_png(proj / "screenshots/unused_orphan.png")
            write_text(proj / "screenshots/.DS_Store", "junk")

            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("pages/主页/发现/推荐/ 或 features/", out)
            self.assertNotIn("subPages", out)
            self.assertIn("当前嵌入了 4 张参考截图（建议 ≤ 3 张）；建议按独立功能拆分或精简截图数量", out)
            self.assertIn("screenshots/unused_orphan.png：未被引用的孤儿截图", out)
            self.assertNotIn(".DS_Store", out)

            (proj / "screenshots/unused_orphan.png").unlink()
            (proj / "features/多图功能.md").unlink()

            # Missing sections / missing <div> / 0 screenshots on normal page & feature
            write_text(
                proj / "pages/坏页.md",
                "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n# 坏页\n\n## 参考截图\n无\n\n## UI 示意\n纯文本\n",
            )
            write_text(
                proj / "features/坏功能.md",
                "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n# 坏功能\n\n## UI 示意\n纯文本\n",
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            for needle in [
                "缺少必含小节「## 页面功能」",
                "缺少必含小节「## 页面跳转」",
                "至少需要嵌入 1 张参考截图",
                "pages/坏页.md：「## UI 示意」小节缺少裸写的 <div",
                "features/坏功能.md：「## UI 示意」小节缺少裸写的 <div",
            ]:
                self.assertIn(needle, err)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "notes/general.md", "# 操作笔记\n\n" + ("字" * 60))
            rc, out, _ = run_validate(proj, limit=20)
            self.assertEqual(rc, 0)
            self.assertIn("超出", out)
            self.assertIn("## 测试注意", out)

        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "screenshots/unused.jpg", "fake")
            rc, out, _ = run_validate(proj)
            self.assertEqual(rc, 0)
            self.assertIn("未被引用的孤儿截图", out)
            self.assertIn("runs/<run_id>/shots/", out)

    def test_dotted_page_names_and_mcp_parity_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "pages/v1.0.md", make_page("v1.0", shot="home.png", jump="[[pages/v1.0/说明]]"))
            write_text(proj / "pages/v1.0/说明.md", make_page("说明", back_action="点击返回", shot="search.png"))
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8") + "- [[pages/v1.0]]\n",
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

            # Shorthand [[v1.0]] preserves dotted stem and suggests [[pages/v1.0]]
            write_text(
                proj / "pages/搜索页.md",
                make_page("搜索页", shot="search.png", jump="[[v1.0]]"),
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("[[pages/v1.0]]", err)

            # Missing pages/v1.0.md reports pages/v1.0.md (NOT pages/v1.md)
            (proj / "pages/v1.0.md").unlink()
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("pages/v1.0.md", err)
            self.assertNotIn("pages/v1.md", err)

        # Quoted empty status vs null/~, back_action list, heading inside <div>, closing </div> line, .MD casing
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "pages/空状态1.md",
                make_page("空状态1", status='""', shot="search.png"),
            )
            write_text(
                proj / "pages/空状态2.md",
                make_page("空状态2", status='"  "', shot="search.png"),
            )
            write_text(
                proj / "features/空状态功能.md",
                make_feature("空状态功能", status="''"),
            )
            write_text(
                proj / "pages/列表返回.md",
                make_page("列表返回", back_action="[返回]", shot="search.png"),
            )
            write_text(
                proj / "pages/含块标题.md",
                "---\nstatus: null\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n\n# 含块标题\n\n"
                "## 参考截图\n\n![[screenshots/search.png]]\n\n"
                "## UI 示意\n\n<div>\n# InsideDiv\n</div>\n\n"
                "## 页面功能\n\n- ok\n\n"
                "## 页面跳转\n\n- [[pages/搜索页]]\n",
            )
            write_text(
                proj / "pages/搜索页.md",
                make_page(
                    "搜索页",
                    status="~",
                    shot="search.png",
                    jump="[[pages/含块标题#InsideDiv]]\n- [[pages/主页.MD#页面功能]]",
                ),
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("pages/空状态1.md", err)
            self.assertIn("pages/空状态2.md", err)
            self.assertIn("features/空状态功能.md", err)
            self.assertIn("status 不能为空字符串", err)
            self.assertIn("back_action 字段必须为标量字符串，不支持列表", err)
            self.assertIn("标题 #InsideDiv", err)
            self.assertIn("断链 [[pages/主页.MD#页面功能]]", err)
            self.assertNotIn("标题 #页面功能 在 pages/主页.MD 中不存在", err)

        # Closing </div> [[pages/不存在]] emits single HTML-block error without double-scanning body link
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "pages/搜索页.md",
                "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n\n# 搜索页\n\n"
                "## 参考截图\n\n![[screenshots/search.png]]\n\n"
                "## UI 示意\n\n<div>\n</div> [[pages/不存在]]\n\n"
                "## 页面功能\n\n- f\n\n## 页面跳转\n\n- 无\n",
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("HTML 块内部不会渲染 Wikilink", err)
            self.assertNotIn("断链 [[pages/不存在]]", err)

    def test_orphan_page_warning_and_clearing(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "pages/孤儿页.md",
                make_page("孤儿页", shot="home.png", jump="[[pages/主页]]：点击返回主页。"),
            )
            rc, out, _ = run_validate(proj)
            self.assertEqual(rc, 0)
            self.assertIn("警告 pages/孤儿页.md：孤儿页面", out)

            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8") + "- [[pages/孤儿页]]\n",
            )
            rc2, out2, _ = run_validate(proj)
            self.assertEqual(rc2, 0)
            self.assertIn("0 个错误，0 个警告", out2)

    def test_dead_end_warnings_and_no_regex_credential_heuristics(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "pages/死胡同页.md", make_page("死胡同页", shot="search.png"))
            write_text(proj / "pages/草稿死胡同.md", make_page("草稿死胡同", status="stub", include_sections=False))
            write_text(proj / "pages/全局死胡同弹窗.md", make_page("全局死胡同弹窗", route="modal", shot="modal.png"))
            write_text(proj / "pages/外部死胡同.md", make_page("外部死胡同", route="external", include_sections=False))
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8")
                + "- [[pages/死胡同页]]\n- [[pages/草稿死胡同]]\n- [[pages/全局死胡同弹窗]]\n- [[pages/外部死胡同]]\n",
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("警告 pages/死胡同页.md：死胡同页面", out)
            self.assertNotIn("pages/草稿死胡同.md", out)
            self.assertNotIn("pages/全局死胡同弹窗.md", out)
            self.assertNotIn("pages/外部死胡同.md", out)

        # Without credentials.yaml, arbitrary prose like "密码: Abc12345" must NOT fail via regex heuristics
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "notes/general.md",
                "# 操作笔记\n\n"
                "- **密码**：支持 8-20 位字符\n"
                "- 示例描述：密码: Abc12345，手机号: 13912345678（非凭据表中的真实账号）\n"
                "- 测试账号引用：`credentials.yaml#/account/default_pwd`\n",
            )
            rc, out, err = run_validate(proj)
            self.assertEqual(rc, 0, err)
            self.assertIn("0 个错误，0 个警告", out)

    def test_provenance_updated_at_and_source_run_rules(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "pages/缺溯源页.md",
                make_page("缺溯源页", updated_at=None, source_run=None, shot="search.png"),
            )
            write_text(
                proj / "pages/非法日期页.md",
                make_page("非法日期页", updated_at="2026-02-30", source_run="runs/bad-id", shot="search.png"),
            )
            write_text(
                proj / "pages/列表溯源页.md",
                "---\nupdated_at: [2026-11-30]\nsource_run: runs/2026-02-30-0123456789\n---\n# 列表溯源页\n## 参考截图\n![[screenshots/search.png]]\n## UI 示意\n<div>x</div>\n## 页面功能\n- f\n## 页面跳转\n- 无\n",
            )
            write_text(
                proj / "features/缺溯源功能.md",
                make_feature("缺溯源功能", updated_at="", source_run=None),
            )
            rc, _, err = run_validate(proj)
            self.assertEqual(rc, 1)
            self.assertIn("缺溯源页.md：缺少必填字段 updated_at", err)
            self.assertIn("缺溯源页.md：缺少必填字段 source_run", err)
            self.assertIn("updated_at `2026-02-30` 不是合法公历日期", err)
            self.assertIn("source_run `runs/bad-id` 格式非法", err)
            self.assertIn("updated_at 字段必须为标量字符串，不支持列表", err)
            self.assertIn("source_run `runs/2026-02-30-0123456789` 格式非法", err)
            self.assertIn("缺溯源功能.md", err)
            self.assertIn("updated_at 不能为空", err)
            self.assertIn("source_run", err)

    def test_credentials_yaml_literal_scan_warnings(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj = build_valid_model2_project(root)
            secret_pw = "V3ry!Secr3tPass#9"
            secret_tok = "tok_live_alpha9988"
            list_pw = "ListItemPass#2026"
            write_text(
                root / "credentials.yaml",
                "example_qa:\n"
                "  accounts:\n"
                "    member:\n"
                "      username: \"13800138000\"\n"
                f"      password: \"{secret_pw}\"\n"
                "      verify_code: \"1234\"\n"
                "      env: dev\n"
                "      placeholder: \"<待填写>\"\n"
                "      short: ab\n"
                "      enabled: true\n"
                "  tokens:\n"
                "    \"tilde~key/slash\":\n"
                f"      - '{secret_tok}'\n"
                f"      - \"{list_pw}\" # env: staging\n",
            )
            # Match in YAML frontmatter (aliases), body (without spaces around punctuation or in table),
            # fenced block, AND result.md via --run
            write_text(
                proj / "pages/搜索页.md",
                make_page(
                    "搜索页",
                    aliases=[secret_pw],
                    shot="search.png",
                    feature=(
                        f"安全文字带注释词 staging 不误报；非边界不误报：device 与 912345 ，占位 <待填写>；\n"
                        f"使用账号 credentials.yaml#/example_qa/accounts/member/username，密码：{secret_pw}\n"
                        f"|账号|credentials.yaml#/example_qa/accounts/member/username|{list_pw}|\n"
                        f"```text\n13800138000\n```\n"
                    ),
                    jump="[[pages/主页]]：点击进入。",
                ),
            )
            run_dir = root / "runs/2026-11-30-a3f27c91bd"
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    "run_id: 2026-11-30-a3f27c91bd\n"
                    "created_at: 2026-11-30T12:00:00\n"
                    "status: passed\n"
                    "project: DemoApp\n"
                    "platform: android\n"
                    "goal: 凭据泄露反查测试\n"
                    "---\n\n"
                    f"# 结果\n\n调试输出 Token：{secret_tok}\n验证码：1234 ，环境：dev\n"
                ),
            )

            # 1. Auto-discovery + --run via CLI
            res = run_cli(str(proj), "--run", str(run_dir))
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stderr.strip(), "")
            out = res.stdout
            self.assertIn("pages/搜索页.md:4：可能存在明文凭据泄露", out)
            self.assertIn("pages/搜索页.md:22：可能存在明文凭据泄露", out)
            self.assertIn("pages/搜索页.md:23：可能存在明文凭据泄露", out)
            self.assertIn("pages/搜索页.md:25：可能存在明文凭据泄露", out)
            self.assertIn("runs/2026-11-30-a3f27c91bd/result.md:12：可能存在明文凭据泄露", out)
            self.assertIn("runs/2026-11-30-a3f27c91bd/result.md:13：可能存在明文凭据泄露", out)
            # Neither plaintext values NOR key paths appear in warnings, and comment values like 'staging' are ignored
            self.assertNotIn("credentials.yaml#/", out)
            self.assertNotIn(secret_pw, out)
            self.assertNotIn(list_pw, out)
            self.assertNotIn(secret_tok, out)
            self.assertNotIn("13800138000", out)

            # Verify boundaries & comment stripping prevent false positives on safe text
            values = CN.parse_credentials_values(root / "credentials.yaml")
            self.assertIn(list_pw, values)
            self.assertNotIn("staging", values)
            safe_lines = [
                "- 引用：`credentials.yaml#/example_qa/accounts/member/password`",
                "- 设备 device 与编号 912345 及 <待填写> 以及 staging 环境",
                "- 极短 ab 与 true",
            ]
            self.assertEqual(CN.find_credential_value_warnings(safe_lines, values), [])

            # 2. Standalone --run mode (without project dir) scans result.md and exits 0
            res_run_only = run_cli("--run", str(run_dir))
            self.assertEqual(res_run_only.returncode, 0, res_run_only.stderr)
            self.assertIn("runs/2026-11-30-a3f27c91bd/result.md:12：可能存在明文凭据泄露", res_run_only.stdout)
            self.assertNotIn(secret_tok, res_run_only.stdout)

            # 3. Explicit --credentials path
            custom_cred = root / "custom/alt_creds.yaml"
            write_text(custom_cred, "alt:\n  secret: CustomOnlySecret!42\n")
            write_text(proj / "notes/general.md", "# 操作笔记\n\n泄露：CustomOnlySecret!42\n")
            res_custom = run_cli(str(proj), "--credentials", str(custom_cred))
            self.assertEqual(res_custom.returncode, 0, res_custom.stderr)
            self.assertIn("notes/general.md:3：可能存在明文凭据泄露", res_custom.stdout)
            self.assertNotIn("CustomOnlySecret!42", res_custom.stdout)


class MoveTests(unittest.TestCase):
    def test_move_leaf_into_subfolder_out_to_toplevel_and_feature(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(
                proj / "notes/general.md",
                "# 操作笔记\n\n"
                "- 直接 [[pages/搜索页]]\n"
                "- 扩展名 [[pages/搜索页.md]]\n"
                "- 标题 [[pages/搜索页#页面功能|搜索功能]]\n"
                "- 表格 | [[pages/搜索页\\|全站检索]] |\n",
            )

            res = run_cli("--move", "pages/搜索页", "pages/全站搜索", str(proj))
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertFalse((proj / "pages/搜索页.md").exists())
            self.assertTrue((proj / "pages/全站搜索.md").is_file())

            note_text = (proj / "notes/general.md").read_text(encoding="utf-8")
            self.assertIn("[[pages/全站搜索]]", note_text)
            self.assertIn("[[pages/全站搜索.md]]", note_text)
            self.assertIn("[[pages/全站搜索#页面功能|搜索功能]]", note_text)
            self.assertIn("[[pages/全站搜索\\|全站检索]]", note_text)

            res2 = run_cli("--move", "pages/全站搜索", "pages/主页/发现/全站搜索", str(proj))
            self.assertEqual(res2.returncode, 0, res2.stderr)
            self.assertTrue((proj / "pages/主页/发现/全站搜索.md").is_file())
            self.assertIn("[[pages/主页/发现/全站搜索]]", (proj / "pages/主页.md").read_text(encoding="utf-8"))

            res3 = run_cli("--move", "features/筛选面板", "features/高级筛选", str(proj))
            self.assertEqual(res3.returncode, 0, res3.stderr)
            self.assertTrue((proj / "features/高级筛选.md").is_file())
            self.assertIn("[[features/高级筛选]]", (proj / "pages/主页/发现.md").read_text(encoding="utf-8"))

            chk = run_cli(str(proj))
            self.assertEqual(chk.returncode, 0, chk.stderr)
            self.assertIn("0 个错误，0 个警告", chk.stdout)

    def test_move_subtree_multi_depth_empty_dir_cleanup_and_single_pass_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "pages/账户.md", make_page("账户", route="layout", shot="home.png", jump="[[pages/搜索页]]：搜索账户功能。"))
            write_text(
                proj / "pages/主页.md",
                make_page(
                    "主页",
                    route="layout",
                    shot="home.png",
                    jump=(
                        "[[pages/主页/发现]]\n"
                        "- [[pages/主页/广场]]\n"
                        "- [[pages/主页/我的]]\n"
                        "- [[pages/主页/我的/设置]]\n"
                        "- [[pages/主页/我的/设置/账号安全]]\n"
                        "- [[pages/账户]]\n"
                        "- [[pages/搜索页]]\n"
                        "- [[pages/全局弹窗]]"
                    ),
                ),
            )

            res = run_cli("--move", "pages/主页/我的", "pages/账户/我的", str(proj))
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertFalse((proj / "pages/主页/我的.md").exists())
            self.assertFalse((proj / "pages/主页/我的").exists())
            for rel_p in [
                "pages/账户/我的.md",
                "pages/账户/我的/侧边菜单.md",
                "pages/账户/我的/设置.md",
                "pages/账户/我的/设置/账号安全.md",
            ]:
                self.assertTrue((proj / rel_p).is_file(), f"missing {rel_p}")

            home_text = (proj / "pages/主页.md").read_text(encoding="utf-8")
            self.assertIn("[[pages/账户/我的]]", home_text)
            self.assertIn("[[pages/账户/我的/设置]]", home_text)
            self.assertIn("[[pages/账户/我的/设置/账号安全]]", home_text)
            self.assertNotIn("[[pages/主页/我的", home_text)

            me_text = (proj / "pages/账户/我的.md").read_text(encoding="utf-8")
            self.assertIn("[[pages/账户/我的/侧边菜单]]", me_text)
            self.assertIn("[[pages/账户/我的/设置]]", me_text)
            settings_text = (proj / "pages/账户/我的/设置.md").read_text(encoding="utf-8")
            self.assertIn("[[pages/账户/我的/设置/账号安全]]", settings_text)
            self.assertIn("[[pages/账户/我的/设置#页面功能]]", (proj / "notes/general.md").read_text(encoding="utf-8"))

            # Empty directory cleanup when moving last child out of temporary parent
            write_text(proj / "pages/临时父.md", make_page("临时父", shot="home.png", jump="[[pages/临时父/临时子]]"))
            write_text(proj / "pages/临时父/临时子.md", make_page("临时子", shot="home.png", jump="[[pages/临时父/临时子/临时孙]]"))
            write_text(proj / "pages/临时父/临时子/临时孙.md", make_page("临时孙", back_action="点击返回", shot="home.png"))
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8") + "- [[pages/临时父]]\n",
            )
            res_tmp = run_cli("--move", "pages/临时父/临时子", "pages/新独立子树", str(proj))
            self.assertEqual(res_tmp.returncode, 0, res_tmp.stderr)
            self.assertTrue((proj / "pages/临时父.md").is_file())
            self.assertFalse((proj / "pages/临时父").exists())
            self.assertTrue((proj / "pages").is_dir())
            self.assertIn("[[pages/新独立子树/临时孙]]", (proj / "pages/新独立子树.md").read_text(encoding="utf-8"))

            chk = run_cli(str(proj))
            self.assertEqual(chk.returncode, 0, chk.stderr)
            self.assertIn("0 个错误，0 个警告", chk.stdout)

    def test_move_preserves_fenced_code_inline_code_and_crlf(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            crlf_note = (
                "# 操作笔记\r\n\r\n"
                "- 实时 [[pages/搜索页]] 与行内 ``[[pages/搜索页]] ` [[pages/搜索页|别名]]`` 并存 [[pages/搜索页#页面功能|功能]]\r\n"
                "- 单反引号 `[[pages/搜索页]]`\r\n\r\n"
                "```markdown\r\n[[pages/搜索页]]\r\n```\r\n\r\n"
                "~~~\r\n[[pages/搜索页#页面功能]]\r\n~~~\r\n"
            )
            with (proj / "notes/general.md").open("w", encoding="utf-8", newline="") as f:
                f.write(crlf_note)

            res = run_cli("--move", "pages/搜索页", "pages/全站搜索", str(proj))
            self.assertEqual(res.returncode, 0, res.stderr)
            with (proj / "notes/general.md").open("r", encoding="utf-8", newline="") as f:
                updated = f.read()

            self.assertIn("\r\n", updated)
            self.assertNotIn("\n\n", updated.replace("\r\n", ""))
            self.assertIn("- 实时 [[pages/全站搜索]] 与行内 ``[[pages/搜索页]] ` [[pages/搜索页|别名]]`` 并存 [[pages/全站搜索#页面功能|功能]]\r\n", updated)
            self.assertIn("- 单反引号 `[[pages/搜索页]]`\r\n", updated)
            self.assertIn("```markdown\r\n[[pages/搜索页]]\r\n```\r\n", updated)
            self.assertIn("~~~\r\n[[pages/搜索页#页面功能]]\r\n~~~\r\n", updated)

    def test_move_post_move_non_blocking_hints(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))

            # 1. Moving branch to top-level -> exit 0 + branch hint
            res1 = run_cli("--move", "pages/主页/发现", "pages/独立发现", str(proj))
            self.assertEqual(res1.returncode, 0, res1.stderr)
            self.assertIn("route: branch", res1.stdout)

            # 2. Moving branch under a page -> exit 0 + branch hint
            res2 = run_cli("--move", "pages/主页/广场/热门", "pages/启动与登录/热门", str(proj))
            self.assertEqual(res2.returncode, 0, res2.stderr)
            self.assertIn("route: branch", res2.stdout)

            # 3. Moving page with back_action to top-level -> exit 0 + back_action hint
            res3 = run_cli("--move", "pages/主页/我的/设置", "pages/独立设置", str(proj))
            self.assertEqual(res3.returncode, 0, res3.stderr)
            self.assertIn("back_action", res3.stdout)

            # 4. Moving modal with back_action to top-level -> exit 0, NO back_action hint
            res4 = run_cli("--move", "pages/主页/我的/侧边菜单", "pages/全局侧边菜单", str(proj))
            self.assertEqual(res4.returncode, 0, res4.stderr)
            self.assertNotIn("back_action", res4.stdout)

    def test_move_rejects_invalid_operations_and_exposes_model2_cli_surface(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            (proj / "pages/已占目录").mkdir(parents=True, exist_ok=True)
            invalid_cases = [
                ("pages/不存在", "pages/新页"),
                ("pages/搜索页", "pages/启动与登录"),
                ("pages/主页/发现", "pages/已占目录"),
                ("pages/搜索页", "pages/无父/搜索页"),
                ("pages/主页", "pages/主页/子页"),
                ("pages/主页/发现", "pages/主页/发现/子/发现"),
                ("pages/搜索页", "features/搜索页"),
                ("features/换头像", "pages/换头像"),
                ("features/换头像", "features/分组/换头像"),
                ("pages/搜索页", "pages/搜索页"),
                ("pages/搜索页.md", "pages/搜索页"),
                ("notes/general", "notes/新笔记"),
                ("index", "pages/index"),
                ("pages/../index", "pages/x"),
            ]
            for old_rel, new_rel in invalid_cases:
                with self.subTest(old_rel=old_rel, new_rel=new_rel):
                    res = run_cli("--move", old_rel, new_rel, str(proj))
                    self.assertNotEqual(res.returncode, 0)
                    self.assertTrue(res.stderr.strip(), f"expected stderr for {old_rel} -> {new_rel}")

            help_res = run_cli("--help")
            self.assertEqual(help_res.returncode, 0)
            self.assertIn("--init", help_res.stdout)
            self.assertIn("--move", help_res.stdout)
            self.assertIn("--limit", help_res.stdout)
            self.assertIn("--credentials", help_res.stdout)
            self.assertIn("--run", help_res.stdout)
            self.assertNotIn("--promote", help_res.stdout)
            self.assertNotIn("--rename", help_res.stdout)

            bad_flag = run_cli("--unsupported-flag", str(proj))
            self.assertNotEqual(bad_flag.returncode, 0)
            self.assertTrue(hasattr(CN, "move_entry"))
            self.assertTrue(hasattr(CN, "derive_parent_id"))

    def test_move_dotted_parent_spaced_wikilinks_and_inline_triple_backticks(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = build_valid_model2_project(Path(tmp))
            write_text(proj / "pages/v1.0.md", make_page("v1.0", shot="home.png", jump="[[pages/v1.0/说明]]"))
            write_text(proj / "pages/v1.0/说明.md", make_page("说明", back_action="点击返回", shot="search.png"))
            write_text(proj / "pages/A.md", make_page("A", back_action="点击返回", shot="search.png"))
            write_text(proj / "pages/A_other.md", make_page("A_other", shot="search.png", jump="[[pages/主页]]：回主页。"))
            write_text(proj / "pages/Other.md", make_page("Other", shot="search.png", jump="[[pages/主页]]：回主页。"))
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8")
                + "- [[pages/v1.0]]\n- [[pages/Host]]\n- [[pages/A_other]]\n- [[pages/Other]]\n",
            )
            write_text(
                proj / "pages/Host.md",
                "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n\n# Host\n\n"
                "## 参考截图\n\n![[screenshots/home.png]]\n\n"
                "## UI 示意\n\n<div>host</div>\n\n"
                "## 页面功能\n\n"
                "- [[pages/A | 空格别名]]\n"
                "- [[ pages/A ]]\n"
                "- [[pages/A #页面功能 | 别名]]\n"
                "- | [[pages/A \\| 表格空格别名]] |\n"
                "- [[./pages/A]]\n"
                "- [[pages/A/]]\n"
                "- [[pages/A_other]]\n"
                "- [[pages/Other|不要改别名里的 pages/A]]\n"
                "- ```[[pages/A]]``` 后面的文字\n"
                "- 行内后真实链接：[[pages/A]]\n\n"
                "~~~markdown ```tilde\n"
                "[[pages/A]]\n"
                "~~~\n\n"
                "## 页面跳转\n\n"
                "- [[pages/A]]\n",
            )
            write_text(
                proj / "notes/general.md",
                "# 操作笔记\n\n"
                "```[[pages/A]]``` 开头三反引号不吞后续行\n\n"
                "- 真实引用：[[pages/A]]\n",
            )

            pre_chk = run_cli(str(proj))
            self.assertEqual(pre_chk.returncode, 0, pre_chk.stderr)

            # Move leaf into dotted parent pages/v1.0/
            mv_dot = run_cli("--move", "pages/A", "pages/v1.0/A", str(proj))
            self.assertEqual(mv_dot.returncode, 0, mv_dot.stderr)
            self.assertTrue((proj / "pages/v1.0/A.md").is_file())

            host_text = (proj / "pages/Host.md").read_text(encoding="utf-8")
            self.assertIn("[[pages/v1.0/A | 空格别名]]", host_text)
            self.assertIn("[[ pages/v1.0/A ]]", host_text)
            self.assertIn("[[pages/v1.0/A #页面功能 | 别名]]", host_text)
            self.assertIn("[[pages/v1.0/A \\| 表格空格别名]]", host_text)
            self.assertIn("[[./pages/v1.0/A]]", host_text)
            self.assertIn("[[pages/v1.0/A/]]", host_text)
            self.assertIn("[[pages/A_other]]", host_text)
            self.assertIn("[[pages/Other|不要改别名里的 pages/A]]", host_text)
            self.assertIn("```[[pages/A]]``` 后面的文字", host_text)
            self.assertIn("- 行内后真实链接：[[pages/v1.0/A]]", host_text)
            self.assertIn("~~~markdown ```tilde\n[[pages/A]]\n~~~", host_text)

            note_text = (proj / "notes/general.md").read_text(encoding="utf-8")
            self.assertIn("```[[pages/A]]``` 开头三反引号不吞后续行", note_text)
            self.assertIn("- 真实引用：[[pages/v1.0/A]]", note_text)

            post_chk = run_cli(str(proj))
            self.assertEqual(post_chk.returncode, 0, post_chk.stderr)
            self.assertIn("0 个错误，0 个警告", post_chk.stdout)

            # Verify rewrite_project_links does not corrupt [[pages/X/missing]] or [[pages/X_other]] in plain text
            write_text(
                proj / "notes/general.md",
                "# 操作笔记\n\n- [[pages/v1.0/A]]\n- [[pages/v1.0/A/missing]]\n- [[pages/v1.0/A_other]]\n",
            )
            CN.rewrite_project_links(proj, [("pages/v1.0/A", "pages/v1.0/B")])
            after_rew = (proj / "notes/general.md").read_text(encoding="utf-8")
            self.assertIn("- [[pages/v1.0/B]]", after_rew)
            self.assertIn("- [[pages/v1.0/A/missing]]", after_rew)
            self.assertIn("- [[pages/v1.0/A_other]]", after_rew)

    def test_result_md_strict_yaml_and_links(self):
        """result.md strict validation: YAML frontmatter, fields, timestamps, body, relative links (no credentials.yaml needed)."""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            proj = root / "projects/DemoApp-android"
            write_text(
                proj / "index.md",
                "---\nname: DemoApp\napp_id: com.example.demo\n---\n\n# DemoApp\n\n## 入口页\n\n- [[pages/主页]]\n",
            )
            write_text(proj / "screenshots/home.jpg", "jpg")
            write_text(
                proj / "pages/主页.md",
                make_page("主页", shot="home.jpg", jump="[[pages/主页]]：刷新。"),
            )
            run_id = "2026-12-03-a1b2c3d4e5"
            run_dir = root / "runs" / run_id
            write_text(run_dir / "shots/0001-home.jpg", "jpg")
            write_text(run_dir / "trees/0001-uitree.txt", "[1080x2400 rotation=0]\n")
            write_text(run_dir / "logs/crash-0001.log", "log")

            # 1. Valid result.md passes with 0 errors and 0 warnings (even without credentials.yaml)
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    f"run_id: {run_id}\n"
                    "created_at: 2026-12-03T12:30:00\n"
                    "status: passed\n"
                    "project: DemoApp\n"
                    "platform: android\n"
                    "goal: 验证首页加载与导航\n"
                    "app_id: com.example.demo\n"
                    "app_version: 1.0.0\n"
                    "device: SERIAL_01\n"
                    "started_at: 2026-12-03T12:25:00\n"
                    "ended_at: 2026-12-03 12:29:45\n"
                    "---\n\n"
                    "# 首页测试结果\n\n"
                    "截图：[首页](shots/0001-home.jpg)，界面树：[首页树](trees/0001-uitree.txt)，日志：[崩溃](logs/crash-0001.log)，"
                    "档案：[主页](../../projects/DemoApp-android/pages/主页.md)。\n"
                    "外部链接忽略：[docs](https://example.com) 与锚点 [结论](#结论)。\n"
                    "行内代码忽略：`[假链接](shots/not-real.jpg)`。\n"
                ),
            )
            ok = run_cli("--run", str(run_dir))
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertIn("含 YAML 头部 1 份；0 个错误，0 个警告", ok.stdout)

            # 2. Missing YAML frontmatter fails
            write_text(run_dir / "result.md", "# 无头部报告\n\n正文。\n")
            no_fm = run_cli("--run", str(run_dir))
            self.assertNotEqual(no_fm.returncode, 0)
            self.assertIn("必须包含 YAML 头部", no_fm.stderr)

            # 3. Bad fields: mismatched run_id, bad timestamp, bad status, bad platform, unknown key, empty optional, empty body
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    "run_id: 2026-12-03-0000000000\n"
                    "created_at: 2026-12-03\n"
                    "status: unknown_status\n"
                    "project: DemoApp\n"
                    "platform: windows\n"
                    "goal: \"\"\n"
                    "started_at: not-a-time\n"
                    "device: \"\"\n"
                    "extra_key: nope\n"
                    "---\n"
                ),
            )
            bad = run_cli("--run", str(run_dir))
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("与所在运行目录", bad.stderr)
            self.assertIn("created_at", bad.stderr)
            self.assertIn("status", bad.stderr)
            self.assertIn("platform", bad.stderr)
            self.assertIn("goal", bad.stderr)
            self.assertIn("started_at", bad.stderr)
            self.assertIn("device", bad.stderr)
            self.assertIn("extra_key", bad.stderr)
            self.assertIn("缺少正文内容", bad.stderr)

            # 4. Broken relative link, absolute path link, and escaping workspace link all fail
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    f"run_id: {run_id}\n"
                    "created_at: 2026-12-03T12:30:00\n"
                    "status: failed\n"
                    "project: DemoApp\n"
                    "platform: android\n"
                    "goal: 断链校验\n"
                    "---\n\n"
                    "- 断链：[缺图](shots/missing.jpg)\n"
                    "- 断树：[缺树](trees/missing.txt)\n"
                    "- 绝对路径：[绝对](/tmp/a.jpg)\n"
                    "- 越界：[越界](../../../etc/passwd)\n"
                ),
            )
            links_err = run_cli(str(proj), "--run", str(run_dir))
            self.assertNotEqual(links_err.returncode, 0)
            self.assertIn("引用的文件不存在：shots/missing.jpg", links_err.stderr)
            self.assertIn("引用的文件不存在：trees/missing.txt", links_err.stderr)
            self.assertIn("trees/...", links_err.stderr)
            self.assertIn("不要写绝对路径：/tmp/a.jpg", links_err.stderr)
            self.assertIn("相对链接越出工作区范围", links_err.stderr)

            # 5. UTC 'Z' and timezone offset (+08:00 / -05:00) suffixes are rejected across created_at / started_at / ended_at
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    f"run_id: {run_id}\n"
                    "created_at: 2026-12-03T04:30:00Z\n"
                    "status: passed\n"
                    "project: DemoApp\n"
                    "platform: android\n"
                    "goal: 拒绝 UTC 和时区后缀\n"
                    "started_at: 2026-12-03T12:25:00+08:00\n"
                    "ended_at: 2026-12-03T12:29:45-05:00\n"
                    "---\n\n"
                    "# 时区后缀拒绝测试\n\n正文。\n"
                ),
            )
            tz_err = run_cli("--run", str(run_dir))
            self.assertNotEqual(tz_err.returncode, 0)
            self.assertIn("不要带 UTC（Z）或时区偏移后缀", tz_err.stderr)
            self.assertIn("created_at", tz_err.stderr)
            self.assertIn("started_at", tz_err.stderr)
            self.assertIn("ended_at", tz_err.stderr)

            # 6. Lowercase z and invalid clock bounds are rejected; space-separated & millisecond local timestamps pass
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    f"run_id: {run_id}\n"
                    "created_at: 2026-12-03T04:30:00z\n"
                    "status: passed\n"
                    "project: DemoApp\n"
                    "platform: android\n"
                    "goal: 边界时间校验\n"
                    "started_at: 2026-12-03T25:00:00\n"
                    "ended_at: 2026-02-30T12:00:00\n"
                    "---\n\n"
                    "# 边界拒绝\n\n正文。\n"
                ),
            )
            tz_bounds = run_cli("--run", str(run_dir))
            self.assertNotEqual(tz_bounds.returncode, 0)
            self.assertIn("不要带 UTC（Z）或时区偏移后缀", tz_bounds.stderr)
            self.assertIn("started_at", tz_bounds.stderr)
            self.assertIn("ended_at", tz_bounds.stderr)

            for sample_ts in ("2026-12-03T12:30:00", "2026-12-03 12:30:00", "2026-12-03T12:30:00.123"):
                write_text(
                    run_dir / "result.md",
                    (
                        "---\n"
                        f"run_id: {run_id}\n"
                        f"created_at: {sample_ts}\n"
                        "status: passed\n"
                        "project: DemoApp\n"
                        "platform: android\n"
                        f"goal: 合法本地时间 {sample_ts}\n"
                        "---\n\n"
                        "# 合法本地时间\n\n正文。\n"
                    ),
                )
                ts_ok = run_cli("--run", str(run_dir))
                self.assertEqual(ts_ok.returncode, 0, f"{sample_ts}: {ts_ok.stderr}")

    def test_project_platform_suffix_enforced_in_init_and_validate(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for bad_name in ("demo", "demo-Android", "demo-web", "-android"):
                res = run_cli("--init", str(root / "projects" / bad_name), "--name", "Demo", "--app-id", "com.demo")
                self.assertEqual(res.returncode, 2, f"expected init reject for {bad_name}")
                self.assertIn("必须以 -android 或 -ios 结尾", res.stderr)

            # Valid -ios suffix initializes and validates cleanly
            ios_proj = root / "projects" / "demo-ios"
            ok_init = run_cli("--init", str(ios_proj), "--name", "Demo", "--app-id", "com.demo")
            self.assertEqual(ok_init.returncode, 0, ok_init.stderr)
            rc_ios, _, err_ios = run_validate(ios_proj)
            self.assertEqual(rc_ios, 0, err_ios)

            # Existing project directory missing suffix fails validation
            bad_proj = root / "projects" / "demo"
            write_text(bad_proj / "index.md", "---\nname: Demo\napp_id: com.demo\n---\n\n# Demo\n")
            rc_bad, _, err_bad = run_validate(bad_proj)
            self.assertNotEqual(rc_bad, 0)
            self.assertIn("必须以 -android 或 -ios 结尾", err_bad)

    def test_runtime_ios_variants_rejected_in_result_and_project_dir_with_os_family_hint(self):
        self.assertEqual(CN.VALID_RESULT_PLATFORMS, {"android", "ios"})
        self.assertEqual(CN.VALID_PROJECT_PLATFORM_SUFFIXES, ("-android", "-ios"))

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            run_id = "2026-12-09-a1b2c3d4e5"
            run_dir = root / "runs" / run_id

            # 1. result.md with runtime platform ios-device / ios-simulator is rejected with OS family 'ios' hint
            for runtime_plat in ("ios-device", "ios-simulator"):
                with self.subTest(result_platform=runtime_plat):
                    write_text(
                        run_dir / "result.md",
                        (
                            "---\n"
                            f"run_id: {run_id}\n"
                            "created_at: 2026-12-09T12:30:00\n"
                            "status: passed\n"
                            "project: DemoApp-ios\n"
                            f"platform: {runtime_plat}\n"
                            "goal: 验证归档平台校验\n"
                            "---\n\n"
                            "# 测试结果\n\n正文。\n"
                        ),
                    )
                    res = run_cli("--run", str(run_dir))
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn(f"platform `{runtime_plat}` 非法", res.stderr)
                    self.assertIn("OS family 'ios'", res.stderr)
                    self.assertIn("platform: ios", res.stderr)

            # Valid result.md with OS family platform: ios passes cleanly
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    f"run_id: {run_id}\n"
                    "created_at: 2026-12-09T12:30:00\n"
                    "status: passed\n"
                    "project: DemoApp-ios\n"
                    "platform: ios\n"
                    "goal: 验证归档平台通过\n"
                    "---\n\n"
                    "# 测试结果\n\n正文。\n"
                ),
            )
            res_ok = run_cli("--run", str(run_dir))
            self.assertEqual(res_ok.returncode, 0, res_ok.stderr)

            # 2. Project directories ending with -ios-device / -ios-simulator are rejected in both --init and validate
            for bad_name in ("demo-ios-device", "demo-ios-simulator"):
                with self.subTest(project_dir=bad_name):
                    bad_dir = root / "projects" / bad_name
                    init_res = run_cli("--init", str(bad_dir), "--name", "Demo", "--app-id", "com.demo")
                    self.assertEqual(init_res.returncode, 2)
                    self.assertIn("必须以 -android 或 -ios 结尾", init_res.stderr)
                    self.assertIn("OS 家族", init_res.stderr)
                    self.assertIn("projects/<项目名>-ios", init_res.stderr)

                    write_text(bad_dir / "index.md", "---\nname: Demo\napp_id: com.demo\n---\n\n# Demo\n")
                    rc_val, _, err_val = run_validate(bad_dir)
                    self.assertEqual(rc_val, 1)
                    self.assertIn("必须以 -android 或 -ios 结尾", err_val)
                    self.assertIn("OS 家族", err_val)
                    self.assertIn("projects/<项目名>-ios", err_val)

    def test_feature_link_in_page_jumps_section_is_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            proj = build_valid_model2_project(Path(td))
            write_text(
                proj / "pages/主页/发现.md",
                make_page(
                    "发现",
                    route="branch",
                    shot="discover.png",
                    feature="筛选见 [[features/筛选面板]]。",
                    jump="[[features/筛选面板]]：错误放进页面跳转。",
                ),
            )
            rc, _, err = run_validate(proj)
            self.assertNotEqual(rc, 0)
            self.assertIn("「## 页面跳转」仅用于 Page -> Page 路由跳转，禁止挂载功能文档", err)

    def test_result_md_bare_empty_fields_and_missing_run_dir_errors(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            proj = build_valid_model2_project(root)
            run_id = "2026-12-03-a1b2c3d4e5"
            run_dir = root / "runs" / run_id

            # 1. Bare-empty required & optional fields must be caught as empty (never coerced to "None")
            write_text(
                run_dir / "result.md",
                (
                    "---\n"
                    f"run_id: {run_id}\n"
                    "created_at: 2026-12-03T12:30:00\n"
                    "status:\n"
                    "project:\n"
                    "platform:\n"
                    "goal:\n"
                    "app_id:\n"
                    "app_version:\n"
                    "device:\n"
                    "---\n\n"
                    "# 空字段测试\n\n正文。\n"
                ),
            )
            bare_res = run_cli("--run", str(run_dir))
            self.assertNotEqual(bare_res.returncode, 0)
            for field in ("status", "project", "platform", "goal"):
                self.assertIn(f"必填字段 `{field}` 不能为空", bare_res.stderr)
            for field in ("app_id", "app_version", "device"):
                self.assertIn(f"`{field}` 为空", bare_res.stderr)
            self.assertNotIn("`None`", bare_res.stderr)

            # 2. Nonexistent --run directory returns non-zero error (both standalone and with project)
            missing_dir = root / "runs" / "2026-12-03-fffffffffe"
            miss_only = run_cli("--run", str(missing_dir))
            self.assertNotEqual(miss_only.returncode, 0)
            self.assertIn("指定的运行目录不存在或不是目录", miss_only.stderr)

            miss_with_proj = run_cli(str(proj), "--run", str(missing_dir))
            self.assertNotEqual(miss_with_proj.returncode, 0)
            self.assertIn("指定的运行目录不存在或不是目录", miss_with_proj.stderr)

            # 3. Passing a file instead of a run directory returns non-zero error
            file_arg = run_cli("--run", str(run_dir / "result.md"))
            self.assertNotEqual(file_arg.returncode, 0)
            self.assertIn("指定的运行目录不存在或不是目录", file_arg.stderr)

            # 4. Existing run directory missing result.md returns non-zero error
            empty_run = root / "runs" / "2026-12-03-0123456789"
            empty_run.mkdir(parents=True, exist_ok=True)
            no_res_only = run_cli("--run", str(empty_run))
            self.assertNotEqual(no_res_only.returncode, 0)
            self.assertIn("指定的运行目录缺少 result.md", no_res_only.stderr)

            no_res_proj = run_cli(str(proj), "--run", str(empty_run))
            self.assertNotEqual(no_res_proj.returncode, 0)
            self.assertIn("指定的运行目录缺少 result.md", no_res_proj.stderr)

            # 5. Symlink result.md returns non-zero error
            sym_run = root / "runs" / "2026-12-03-abcdef0123"
            sym_run.mkdir(parents=True, exist_ok=True)
            (sym_run / "result.md").symlink_to(run_dir / "result.md")
            sym_res = run_cli("--run", str(sym_run))
            self.assertNotEqual(sym_res.returncode, 0)
            self.assertIn("result.md 不能为符号链接", sym_res.stderr)

    def test_nested_layout_dead_end_parity_self_links_screenshot_traversal_and_anchors(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            proj = build_valid_model2_project(root)

            # 1. Nested layout with a single branch child still gets lateral edge via outer layout
            (proj / "pages/主页/广场/关注.md").unlink()
            write_text(
                proj / "pages/主页/广场.md",
                make_page(
                    "广场",
                    route="layout",
                    shot="square.png",
                    jump="[[pages/主页/广场/热门]]：切热门。",
                ),
            )
            rc_nested, out_nested, err_nested = run_validate(proj)
            self.assertEqual(rc_nested, 0, err_nested)
            self.assertIn("0 个错误，0 个警告", out_nested)

            # 2. Layout nested under a non-layout page does NOT climb past non-layout parent
            write_text(
                proj / "pages/搜索页/内层布局.md",
                make_page(
                    "内层布局",
                    route="layout",
                    shot="search.png",
                    jump="[[pages/搜索页/内层布局/单分支]]：进入单分支。",
                ),
            )
            write_text(
                proj / "pages/搜索页/内层布局/单分支.md",
                make_page("单分支", route="branch", shot="search.png"),
            )
            write_text(
                proj / "pages/搜索页.md",
                make_page(
                    "搜索页",
                    shot="search.png",
                    jump="[[pages/全局弹窗]]：触发帮助浮层。\n- [[pages/搜索页/内层布局]]：打开内层布局。",
                ),
            )
            rc_stop, out_stop, err_stop = run_validate(proj)
            self.assertEqual(rc_stop, 0, err_stop)
            self.assertIn("警告 pages/搜索页/内层布局/单分支.md：死胡同页面", out_stop)

            # 3. Self-link alone does NOT exempt a page from orphan or dead-end warnings
            write_text(
                proj / "pages/自环页.md",
                make_page("自环页", shot="search.png", jump="[[pages/自环页]]：刷新本页。"),
            )
            rc_self, out_self, err_self = run_validate(proj)
            self.assertEqual(rc_self, 0, err_self)
            self.assertIn("警告 pages/自环页.md：孤儿页面", out_self)
            self.assertIn("警告 pages/自环页.md：死胡同页面", out_self)
            (proj / "pages/自环页.md").unlink()
            (proj / "pages/搜索页/内层布局/单分支.md").unlink()
            (proj / "pages/搜索页/内层布局").rmdir()
            (proj / "pages/搜索页/内层布局.md").unlink()
            (proj / "pages/搜索页").rmdir()

            # 4. # ^block and whitespace-only #   anchors do not emit false broken heading errors
            write_text(
                proj / "pages/搜索页.md",
                make_page(
                    "搜索页",
                    shot="search.png",
                    feature="块引用 [[# ^blk1]]、跨页块 [[pages/主页# ^blk2]]、空锚点 [[#   ]] 与 [[pages/主页#   ]]。",
                    jump="[[pages/全局弹窗]]：触发帮助浮层。",
                ),
            )
            rc_anc, out_anc, err_anc = run_validate(proj)
            self.assertEqual(rc_anc, 0, err_anc)
            self.assertIn("0 个错误，0 个警告", out_anc)

            # 5. Path traversal screenshots/../outside.png is rejected
            write_png(proj / "outside.png")
            write_text(
                proj / "pages/搜索页.md",
                make_page("搜索页", shot="../outside.png", jump="[[pages/全局弹窗]]：触发帮助浮层。"),
            )
            rc_trav, _, err_trav = run_validate(proj)
            self.assertEqual(rc_trav, 1)
            self.assertIn("找不到嵌入的图片文件：screenshots/../outside.png", err_trav)

            # 6. back_action on nested page whose parent page is missing does NOT exempt dead-end
            write_text(
                proj / "pages/缺失父/孤立子页.md",
                make_page("孤立子页", back_action="点击返回", shot="search.png"),
            )
            rc_mp, out_mp, err_mp = run_validate(proj)
            self.assertEqual(rc_mp, 1)
            self.assertIn("pages/缺失父", err_mp)
            self.assertIn("警告 pages/缺失父/孤立子页.md：死胡同页面", out_mp)

    def test_move_case_only_rename_mismatched_case_refusal_and_nfc_parity(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            proj = build_valid_model2_project(root)

            write_text(
                proj / "pages/alpha.md",
                make_page("alpha", route="layout", shot="search.png", jump="[[pages/alpha/child]]：进子页。"),
            )
            write_text(
                proj / "pages/alpha/child.md",
                make_page("child", route="branch", back_action="点击返回", shot="search.png"),
            )
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8") + "- [[pages/alpha]]\n",
            )
            write_text(
                proj / "notes/general.md",
                "# 操作笔记\n\n"
                "- 常规 [[pages/alpha]]\n"
                "- 多重相对前缀 [[././pages/alpha]]\n"
                "- 反斜杠 [[pages\\alpha]]\n"
                "- 子页反斜杠 [[.\\pages\\alpha\\child]]\n",
            )

            # 1. Mismatched case in old_rel (file & parent dir) must fail loudly
            bad_case_file = run_cli("--move", "pages/Alpha", "pages/Beta", str(proj))
            self.assertNotEqual(bad_case_file.returncode, 0)
            self.assertTrue(bad_case_file.stderr.strip())
            self.assertIn("alpha.md", os.listdir(proj / "pages"))

            bad_case_parent = run_cli("--move", "pages/Alpha/child", "pages/BetaChild", str(proj))
            self.assertNotEqual(bad_case_parent.returncode, 0)
            self.assertTrue(bad_case_parent.stderr.strip())

            # 2. Case-insensitive self-subtree move must be blocked
            self_sub = run_cli("--move", "pages/alpha", "pages/Alpha/sub", str(proj))
            self.assertNotEqual(self_sub.returncode, 0)
            self.assertTrue(self_sub.stderr.strip())

            # 3. Case-only rename (with subtree) succeeds via two-step temp rename and updates links
            ok_case = run_cli("--move", "pages/alpha", "pages/Alpha", str(proj))
            self.assertEqual(ok_case.returncode, 0, ok_case.stderr)
            page_entries = os.listdir(proj / "pages")
            self.assertIn("Alpha.md", page_entries)
            self.assertIn("Alpha", page_entries)
            self.assertNotIn("alpha.md", page_entries)
            self.assertNotIn("alpha", page_entries)
            self.assertIn("child.md", os.listdir(proj / "pages" / "Alpha"))

            notes_text = (proj / "notes/general.md").read_text(encoding="utf-8")
            self.assertIn("[[pages/Alpha]]", notes_text)
            self.assertIn("[[././pages/Alpha]]", notes_text)
            self.assertIn("[[pages/Alpha]]", notes_text)
            self.assertNotIn("pages\\alpha", notes_text)
            self.assertIn("[[.\\pages/Alpha/child]]", notes_text)

            # 4. Unicode NFC/NFD parity between disk filenames and NFC wikilinks
            nfd_name = unicodedata.normalize("NFD", "Café")
            nfc_name = unicodedata.normalize("NFC", "Café")
            write_png(proj / "screenshots" / f"{nfd_name}.png")
            write_text(
                proj / "pages" / f"{nfd_name}.md",
                make_page(nfc_name, shot=f"{nfc_name}.png", jump="[[pages/主页]]：回主页。"),
            )
            write_text(
                proj / "index.md",
                (proj / "index.md").read_text(encoding="utf-8") + f"- [[pages/{nfc_name}]]\n",
            )
            chk = run_cli(str(proj))
            self.assertEqual(chk.returncode, 0, chk.stderr)
            self.assertIn("0 个错误，0 个警告", chk.stdout)


if __name__ == "__main__":
    unittest.main()
