// Package assets contains the defaults distributed with jlab.
package assets

import "embed"

// Files contains the initial uv project and Jupyter settings.
//
//go:embed .python-version pyproject.toml uv.lock _defaults
var Files embed.FS

// Extensions contains the prebuilt JupyterLab frontend bundles.
//
//go:embed _extensions
var Extensions embed.FS

// Server is the local kernel integration for JupyterLab.
//
//go:embed jupyter_bridge.py
var Server string
