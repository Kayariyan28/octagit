# issue2pr setup on macOS with VS Code

This file accompanies the chat instructions and gives you a copy-paste-friendly setup flow.

## 1. Install base tools

Option A — if you already use Homebrew:

```bash
xcode-select --install
brew install python git gh
```

Option B — install Python from python.org, GitHub CLI from GitHub, and keep using macOS Git if preferred.

## 2. Create a workspace folder

```bash
mkdir -p ~/Projects/issue2pr
cd ~/Projects/issue2pr
code .
```

## 3. In VS Code

- Install the Python extension.
- Open the integrated terminal.
- Create and activate a virtual environment.

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
```

## 4. Add the project files

Create these files in the VS Code Explorer:

- `pyproject.toml`
- `.env.example`
- `README.md`
- `issue2pr/__init__.py`
- `issue2pr/main.py`

Then paste in the starter files from the bundle.

## 5. Install dependencies

```bash
python -m pip install -e .
```

## 6. Configure auth

```bash
gh auth login
gh auth setup-git
cp .env.example .env
```

Then open `.env` and fill any provider you actually have.

## 7. Test on a toy repo

```bash
mkdir -p /tmp/demo-bug
cd /tmp/demo-bug
git init

cat > app.py <<'PY'
def add(a, b):
    return a - b
PY

cat > test_app.py <<'PY'
from app import add

def test_add():
    assert add(2, 3) == 5
PY

cat > issue.md <<'MD'
Title: Fix incorrect addition function

The function add(a, b) currently returns the wrong result.
Please make the smallest possible fix and keep the code simple.
MD
```

Run your tool:

```bash
cd ~/Projects/issue2pr
source .venv/bin/activate
issue2pr --repo /tmp/demo-bug --issue-file /tmp/demo-bug/issue.md --test-command "pytest -q"
```

## 8. Run on a real repo

```bash
cd /path/to/your-target-repo
git checkout -b fix/issue-123

cd ~/Projects/issue2pr
source .venv/bin/activate
issue2pr --repo /path/to/your-target-repo --issue-file /path/to/your-target-repo/issue.md --test-command "pytest -q"
```

## 9. Publish

Inside the `issue2pr` project:

```bash
git init
git add -A
git commit -m "feat: issue2pr with multi-provider support"
gh repo create issue2pr --public --source=. --remote=origin --push
```
