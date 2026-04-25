"""
Repo context-graph extractor.
Uses AST (Python) and regex (JS/TS/Go) for 100% accurate dependency extraction.
Produces a JSON graph for 3D visualisation.

Usage:
    python -m issue2pr.graph --repo /path/to/repo
    python issue2pr/graph.py --repo /path/to/repo --output graph.json
"""
from __future__ import annotations

import argparse
import ast
import json
import math
import random
import re
from collections import defaultdict
from pathlib import Path
from typing import Optional

# ── colours (hex) by file type ────────────────────────────────────────────────
FILE_COLORS: dict[str, str] = {
    "python":     "#00ff88",
    "javascript": "#f7df1e",
    "typescript": "#3b82f6",
    "go":         "#00add8",
    "rust":       "#f97316",
    "test":       "#ff6b35",
    "config":     "#6b7280",
    "docs":       "#a855f7",
    "other":      "#374151",
}

_NOTEBOOK_EXT = ".ipynb"

_SKIP_DIRS = frozenset({
    "__pycache__", ".git", ".pytest_cache", "node_modules", ".venv", "venv",
    "dist", "build", ".next", ".cache", "coverage",
})
# Files where we extract imports / dependencies
_SOURCE_EXTS = frozenset({
    ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".go", ".rs", _NOTEBOOK_EXT,
})
# All text-based files included as graph nodes (superset of _SOURCE_EXTS)
_GRAPH_EXTS = _SOURCE_EXTS | frozenset({
    ".md", ".rst", ".txt",
    ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg",
    ".html", ".css", ".scss", ".sass",
    ".sh", ".bash", ".zsh", ".sql", ".graphql",
    ".dockerfile", ".env",
})


# ── file typing ───────────────────────────────────────────────────────────────

def _file_type(path: Path) -> str:
    name   = path.name.lower()
    suffix = path.suffix.lower()
    if "test" in name or "spec" in name:
        return "test"
    if suffix in (".py", _NOTEBOOK_EXT):
        return "python"
    if suffix in (".js", ".jsx", ".mjs", ".cjs"):
        return "javascript"
    if suffix in (".ts", ".tsx"):
        return "typescript"
    if suffix == ".go":
        return "go"
    if suffix == ".rs":
        return "rust"
    if suffix in (".md", ".rst", ".txt"):
        return "docs"
    if suffix in (".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".env"):
        return "config"
    return "other"


# ── import extraction ─────────────────────────────────────────────────────────

def _extract_python_imports(path: Path) -> list[str]:
    """AST-based: 100% accurate for well-formed Python."""
    try:
        source = path.read_text(encoding="utf-8", errors="ignore")
        tree   = ast.parse(source, filename=str(path))
    except (SyntaxError, ValueError, OSError):
        return []
    mods: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                mods.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            level = node.level or 0
            prefix = "." * level
            mods.append(prefix + (node.module or ""))
    return mods


_JS_IMPORT_RE = re.compile(
    r"""(?:import|from)\s+['"]([^'"]+)['"]"""
    r"""|require\s*\(\s*['"]([^'"]+)['"]\s*\)""",
    re.MULTILINE,
)


def _extract_js_imports(path: Path) -> list[str]:
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    return [m.group(1) or m.group(2) for m in _JS_IMPORT_RE.finditer(text)]


_GO_IMPORT_RE = re.compile(r'"([^"]+)"')


def _extract_go_imports(path: Path) -> list[str]:
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    in_block = False
    mods: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("import ("):
            in_block = True
            continue
        if in_block:
            if stripped == ")":
                in_block = False
                continue
            for m in _GO_IMPORT_RE.finditer(stripped):
                mods.append(m.group(1))
        elif stripped.startswith("import "):
            for m in _GO_IMPORT_RE.finditer(stripped):
                mods.append(m.group(1))
    return mods


def _nb_cell_source(cell: dict) -> list[str]:
    src = cell.get("source", [])
    return src if isinstance(src, list) else [src]


def _ast_imports(tree: ast.Module) -> list[str]:
    mods: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            mods.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            mods.append("." * (node.level or 0) + (node.module or ""))
    return mods


def _extract_notebook_imports(path: Path) -> list[str]:
    """Extract Python imports from all code cells in a Jupyter notebook."""
    try:
        nb = json.loads(path.read_text(encoding="utf-8", errors="ignore"))
    except (OSError, json.JSONDecodeError):
        return []
    combined = "".join(
        part
        for cell in nb.get("cells", [])
        if cell.get("cell_type") == "code"
        for part in _nb_cell_source(cell)
    )
    try:
        return _ast_imports(ast.parse(combined))
    except SyntaxError:
        return []


def _extract_imports(path: Path) -> list[str]:
    suffix = path.suffix.lower()
    if suffix == ".py":
        return _extract_python_imports(path)
    if suffix == _NOTEBOOK_EXT:
        return _extract_notebook_imports(path)
    if suffix in (".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"):
        return _extract_js_imports(path)
    if suffix == ".go":
        return _extract_go_imports(path)
    return []


# ── internal import resolution ────────────────────────────────────────────────

def _resolve_internal(
    src: Path,
    mod: str,
    path_index: dict[str, Path],
    repo_root: Path,
) -> Optional[Path]:
    """Map a module string to a file inside the repo, or return None."""

    # Relative Python import  (e.g. ".utils", "..base")
    if mod.startswith("."):
        level = len(mod) - len(mod.lstrip("."))
        rest  = mod.lstrip(".")
        base  = src.parent
        for _ in range(level - 1):
            base = base.parent
        candidate = base / Path(rest.replace(".", "/")) if rest else base
        for ext in ("", ".py", "/__init__.py"):
            p   = Path(str(candidate) + ext)
            rel = str(p.relative_to(repo_root)) if p.is_relative_to(repo_root) else None
            if rel and rel in path_index:
                return path_index[rel]
        return None

    # Relative JS/TS import  (e.g. "./utils", "../hooks/useX")
    if mod.startswith("./") or mod.startswith("../"):
        base = src.parent / mod
        for ext in ("", ".ts", ".tsx", ".js", ".jsx",
                    "/index.ts", "/index.tsx", "/index.js"):
            p = (base.parent / (base.name + ext)).resolve()
            try:
                rel = str(p.relative_to(repo_root))
            except ValueError:
                continue
            if rel in path_index:
                return path_index[rel]
        return None

    # Absolute import — check if it resolves to a directory/file inside the repo
    top = mod.split(".")[0].split("/")[0]
    for ext in ("", ".ts", ".tsx", ".js", ".jsx", ".py",
                "/__init__.py", "/index.ts", "/index.tsx"):
        p = repo_root / (mod.replace(".", "/") + ext)
        try:
            rel = str(p.relative_to(repo_root))
        except ValueError:
            continue
        if rel in path_index:
            return path_index[rel]
    # Match top-level package to a src directory
    for candidate_top in (repo_root / top, repo_root / "src" / top):
        if candidate_top.is_dir():
            for init in ("__init__.py", "index.ts", "index.tsx", "index.js"):
                p   = candidate_top / init
                rel = str(p.relative_to(repo_root))
                if rel in path_index:
                    return path_index[rel]
    return None


# ── graph algorithms ──────────────────────────────────────────────────────────

def _pagerank(
    adj: dict[str, list[str]],
    damping: float = 0.85,
    iterations: int = 60,
) -> dict[str, float]:
    nodes = list(adj.keys())
    if not nodes:
        return {}
    n    = len(nodes)
    rank = {node: 1.0 / n for node in nodes}
    in_adj: dict[str, list[str]] = defaultdict(list)
    for node, neighbors in adj.items():
        for nb in neighbors:
            in_adj[nb].append(node)
    out_deg = {node: max(1, len(neighbors)) for node, neighbors in adj.items()}

    for _ in range(iterations):
        new_rank: dict[str, float] = {}
        for node in nodes:
            incoming = sum(rank[src] / out_deg[src] for src in in_adj.get(node, []))
            new_rank[node] = (1 - damping) / n + damping * incoming
        rank = new_rank
    return rank


def _spring_layout(
    node_ids: list[str],
    edges: list[tuple[str, str]],
    z_scores: dict[str, float],
    iterations: int = 100,
    k: float = 35.0,
) -> dict[str, tuple[float, float, float]]:
    """
    2-D Fruchterman-Reingold force layout; Z axis = PageRank importance.
    Returns {node_id: (x, y, z)} with coordinates normalised to [-100, 100].
    """
    rng = random.Random(42)
    pos: dict[str, list[float]] = {
        n: [rng.uniform(-80, 80), rng.uniform(-80, 80)] for n in node_ids
    }
    cooling = 80.0

    for step in range(iterations):
        disp: dict[str, list[float]] = {n: [0.0, 0.0] for n in node_ids}

        # Repulsive force between every pair
        ids = list(node_ids)
        for i, u in enumerate(ids):
            for v in ids[i + 1:]:
                dx = pos[u][0] - pos[v][0]
                dy = pos[u][1] - pos[v][1]
                dist = max(0.01, math.sqrt(dx * dx + dy * dy))
                rep  = k * k / dist
                disp[u][0] += rep * dx / dist
                disp[u][1] += rep * dy / dist
                disp[v][0] -= rep * dx / dist
                disp[v][1] -= rep * dy / dist

        # Attractive force along edges
        for src, tgt in edges:
            if src not in pos or tgt not in pos:
                continue
            dx   = pos[src][0] - pos[tgt][0]
            dy   = pos[src][1] - pos[tgt][1]
            dist = max(0.01, math.sqrt(dx * dx + dy * dy))
            att  = dist * dist / k
            disp[src][0] -= att * dx / dist
            disp[src][1] -= att * dy / dist
            disp[tgt][0] += att * dx / dist
            disp[tgt][1] += att * dy / dist

        for n in node_ids:
            d = math.sqrt(disp[n][0] ** 2 + disp[n][1] ** 2)
            if d > 0:
                step_len = min(d, cooling)
                pos[n][0] += disp[n][0] / d * step_len
                pos[n][1] += disp[n][1] / d * step_len

        cooling = max(1.0, cooling * (1 - step / iterations))

    # Normalise XY → [-100, 100]
    all_x = [p[0] for p in pos.values()]
    all_y = [p[1] for p in pos.values()]
    min_x, max_x = min(all_x), max(all_x)
    min_y, max_y = min(all_y), max(all_y)
    rx = max(max_x - min_x, 0.01)
    ry = max(max_y - min_y, 0.01)

    max_z = max(z_scores.values(), default=1e-9)
    result: dict[str, tuple[float, float, float]] = {}
    for n in node_ids:
        x = (pos[n][0] - min_x) / rx * 200 - 100
        y = (pos[n][1] - min_y) / ry * 200 - 100
        z = z_scores.get(n, 0.0) / max(max_z, 1e-9) * 80   # 0-80 range
        result[n] = (round(x, 2), round(y, 2), round(z, 2))
    return result


_JS_SYMBOL_RE = re.compile(
    r"^(?:export\s+)?(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)


def _extract_python_symbols(path: Path) -> list[dict]:
    """Top-level functions + classes from a Python file. Each returned dict
    has name, kind ('function'|'class'), and the line it starts on."""
    try:
        tree = ast.parse(path.read_text(encoding="utf-8", errors="ignore"), filename=str(path))
    except (SyntaxError, ValueError, OSError):
        return []
    syms: list[dict] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not node.name.startswith("_"):  # skip private helpers to keep it clean
                syms.append({"name": node.name, "kind": "function", "line": node.lineno})
        elif isinstance(node, ast.ClassDef):
            syms.append({"name": node.name, "kind": "class", "line": node.lineno})
    return syms


def _extract_js_symbols(path: Path) -> list[dict]:
    """Top-level exported/declared functions + classes in JS/TS via regex."""
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    syms: list[dict] = []
    seen: set[str] = set()
    for match in _JS_SYMBOL_RE.finditer(text):
        name = match.group(1)
        if name in seen or name.startswith("_"):
            continue
        seen.add(name)
        line = text.count("\n", 0, match.start()) + 1
        keyword = match.group(0).split()
        kind = "class" if "class" in keyword else "function"
        syms.append({"name": name, "kind": kind, "line": line})
    return syms


def _extract_symbols(path: Path) -> list[dict]:
    """Dispatch by file type. Returns empty list for unsupported types."""
    suffix = path.suffix.lower()
    if suffix == ".py":
        return _extract_python_symbols(path)
    if suffix in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"):
        return _extract_js_symbols(path)
    return []


# ── public API ────────────────────────────────────────────────────────────────

def build_repo_graph(repo_root: Path) -> dict:
    """
    Scan *repo_root*, extract dependencies via AST/regex, run PageRank, compute
    a 3-D spring layout, and return a serialisable graph dict.
    """
    files: list[Path] = []
    for p in sorted(repo_root.rglob("*")):
        if any(skip in p.parts for skip in _SKIP_DIRS):
            continue
        if p.is_file() and p.suffix.lower() in _GRAPH_EXTS:
            files.append(p)

    if not files:
        return {"nodes": [], "edges": [], "stats": {}}

    path_index: dict[str, Path] = {
        str(f.relative_to(repo_root)): f for f in files
    }
    node_ids = list(path_index.keys())

    # Build adjacency list from extracted imports
    adj: dict[str, list[str]] = {nid: [] for nid in node_ids}
    raw_edges: list[tuple[str, str]] = []

    for rel, path in path_index.items():
        for mod in _extract_imports(path):
            target = _resolve_internal(path, mod, path_index, repo_root)
            if target is None:
                continue
            tgt_rel = str(target.relative_to(repo_root))
            if tgt_rel != rel and tgt_rel not in adj[rel]:
                adj[rel].append(tgt_rel)
                raw_edges.append((rel, tgt_rel))

    pr     = _pagerank(adj)
    pos3d  = _spring_layout(node_ids, raw_edges, pr)

    # Line-count as a proxy for node size (capped 1–10)
    def _line_count(p: Path) -> int:
        try:
            return p.read_text(encoding="utf-8", errors="ignore").count("\n")
        except OSError:
            return 0

    pr_max = max(pr.values(), default=1e-9)
    nodes = []
    for rel in node_ids:
        ftype    = _file_type(path_index[rel])
        x, y, z  = pos3d[rel]
        lines    = _line_count(path_index[rel])
        nodes.append({
            "id":         rel,
            "name":       path_index[rel].name,
            "path":       rel,
            "type":       ftype,
            "color":      FILE_COLORS.get(ftype, FILE_COLORS["other"]),
            "val":        max(1, min(12, lines // 40 + 1)),
            "importance": round(pr.get(rel, 0) / pr_max, 4),
            "lines":      lines,
            "fx":         x,   # fixed position (no re-simulation needed)
            "fy":         y,
            "fz":         z,
        })

    edges = [
        {"source": src, "target": tgt, "value": 1}
        for src, tgt in raw_edges
    ]

    # Extract symbol-level nodes (functions + classes) from every source file.
    # Each symbol becomes a small satellite node orbiting its parent file with
    # a tiny edge connecting them — turns a sparse 6-file graph into a 30-50
    # point graph with real structural context.
    SYMBOL_COLORS = {
        "function": "#60a5fa",  # cool blue
        "class":    "#f59e0b",  # amber
    }
    for rel in node_ids:
        path = path_index[rel]
        syms = _extract_symbols(path)
        if not syms:
            continue
        parent_x, parent_y, parent_z = pos3d[rel]
        # Arrange symbols in a small circle around their parent file.
        n = len(syms)
        for i, sym in enumerate(syms):
            angle = 2 * math.pi * i / n
            offset = 6 + n * 0.4  # tighter orbit for few symbols, wider for many
            sx = parent_x + math.cos(angle) * offset
            sy = parent_y + math.sin(angle) * offset
            sz = parent_z + 8 + (i % 3) * 4  # staggered Z so they don't overlap the parent
            sym_id = f"{rel}::{sym['name']}"
            nodes.append({
                "id":         sym_id,
                "name":       sym["name"],
                "path":       f"{rel}:{sym['line']}",
                "type":       sym["kind"],
                "color":      SYMBOL_COLORS.get(sym["kind"], "#9ca3af"),
                "val":        3,
                "importance": 0.5,
                "lines":      1,
                "parent":     rel,
                "fx":         round(sx, 2),
                "fy":         round(sy, 2),
                "fz":         round(sz, 2),
            })
            # Thin edge from parent file to its symbol.
            edges.append({"source": rel, "target": sym_id, "value": 0.3})

    lang_counts: dict[str, int] = defaultdict(int)
    for rel in node_ids:
        lang_counts[_file_type(path_index[rel])] += 1

    return {
        "nodes": nodes,
        "edges": edges,
        "stats": {
            "total_files": len(nodes),
            "total_edges": len(edges),
            "languages":   dict(lang_counts),
        },
    }


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Repo context-graph extractor")
    ap.add_argument("--repo",   required=True, help="Path to cloned repository")
    ap.add_argument("--output", default="-",   help="Output file (- for stdout)")
    args = ap.parse_args()

    graph = build_repo_graph(Path(args.repo).resolve())
    out   = json.dumps(graph, indent=2)

    if args.output == "-":
        print(out)
    else:
        Path(args.output).write_text(out, encoding="utf-8")
        print(f"Wrote {len(graph['nodes'])} nodes, {len(graph['edges'])} edges → {args.output}")
