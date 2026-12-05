# BIM BAM - IFC & XKT Viewer

BIM BAM is a Building Information Modeling (BIM) viewer for the browser and Windows desktop, built with **Xeokit SDK**, **Vite**, **Express**, and **Electron**. It loads, converts, and inspects IFC models and includes tools for quantity takeoff, estimation, measurement, and georeferencing.

## Windows Quick Start

Double-click `dist_desktop/BIM BAM 1.1.0.exe` after building it. The portable Windows x64 executable needs no installer, companion folder, or separate development server. The app saves its SQLite database and uploads in the Electron user-data folder, not beside the executable. Some conversion and analysis tools still require external runtimes or services.

---

## 🚀 Key Features

### 1. Model Loading & Formats
* **Multi-Format Support**: Load standard industry `.ifc` models, web-optimized `.xkt` files, LiDAR point cloud `.las`/`.laz` files, and `.gltf`/`.glb` 3D assets.
* **Point Cloud (LiDAR) Viewer**: Direct client-side rendering of point cloud models using Xeokit's native `LASLoaderPlugin` and `GLTFLoaderPlugin`.
* **Density / Performance Optimization**: Configurable **Point Cloud Load Step (Skip)** controls to load every N-th point, reducing memory footprint and allowing large `.laz` files to parse in seconds.
* **Dual Client-side Engines**:
  * **Web-IFC**: Ultra-fast WebAssembly-based parsing.
  * **IfcOpenShell (via Pyodide)**: Run Python-based IFC parsing directly in your browser.
* **Append Mode**: Load multiple BIM models and point clouds concurrently in the same viewport.

### 2. High-Performance Conversion API
* An integrated **Express backend** processes uploaded `.ifc` files, converts them to `.xkt` on the fly using `@xeokit/xeokit-convert`, and streams the optimized file back to the browser for instant visualization.

### 3. Revit (.rvt) Converter & Viewer
* **Revit to XKT Conversion**: Convert native Revit `.rvt` files into web-optimized `.xkt` models using the **Creoox Xeokit Data Engine API** (requires `XDES_API_URL`, `XDES_API_CLIENT_ID`, and `XDES_API_CLIENT_SECRET` inputs).
* **Custom Revit tree hierarchy**:
  * 📋 **Instances**: flat alphabetical list of elements.
  * 🗂️ **Families**: Category → Family → Type → Instance hierarchy.
  * 🏢 **Levels**: Level nodes sorted by elevation containing nested families.
* **Revit Parameter Inspector**: Clicking on Revit objects queries their properties directly from the Data Engine's `.json` metadata, rendering rich ParameterGroups with units.

### 4. Model Explorer & Properties Panel
* **Model Tree**: Structural spatial hierarchy panel with checkboxes to toggle element visibility, synchronized dynamically with 3D model clicks.
* **Properties Inspector**: Detailed overview of attributes, properties, and custom quantities grouped by IFC Property Sets.
* **Similar Selection**: Select all objects matching the selected component's IFC Type (e.g. all columns or standard wall cases) with one click.

### 5. Real-time Analysis & Sections
* **Interactive Section Planes**: Slice models using 3D cut planes. Add planes by clicking directly on surfaces or centering them automatically, and manipulate them using built-in translation gizmos.
* **Visibility Controls**: Hide, isolate, or show all elements instantly.

### 6. Quantity Take-Off (QTO) & Element Overrides
* Scan model properties to harvest structural quantities (Volume, Area, Count, etc.).
* Review materials and sizes in a spreadsheet-like interface.
* **3D Canvas Interactive Highlighting**: Clicking any element name link zooms and highlights the element in the 3D viewer and automatically auto-closes the sheet panel for an unobstructed view.
* **Overrides & IFC Correction**: Override calculated volume/area, apply IFC type corrections, and override WBS classification mappings dynamically.

### 7. Measurement Toolbar
* **Distance**: Measure direct 3D vertex-to-vertex distances.
* **Multiline**: Measure accumulated chain lengths.
* **Angle**: Calculate angles between surfaces or vectors.
* **Area**: Calculate closed surface areas.
* **Spot Elevation**: Query exact XYZ coordinates and heights of point-selections.
* **Vertex Snapping**: Active snapping for precise architectural measurements.

### 8. Georeferencing & Cesium Globe Integration
* Georeference your models using **Easting (X)**, **Northing (Y)**, **True North Angle**, **EPSG Coordinate Systems**, and **Vertical Datum**.
* Project the georeferenced model onto an interactive 3D **Cesium World Terrain** dynamically to visualize your building in its real-world geographical context. Use your own **Cesium Ion Token** for terrain streaming to make project sites realistic.

### 9. Solar Position & Lighting
* **Astronomic Solar Calculations**: Compute solar azimuth and altitude based on geographical coordinates (Easting/Northing converted dynamically to Latitude/Longitude via Proj4) and Date & Time using Jean Meeus' standard astronomical algorithms.
* **Hemisphere Lighting Model**: Simulates a graduated sky hemisphere (gradient background matching the Three.js hemisphere light example), ground bounce reflection, and direct warm sunlight.
* **3D Sun Helper**: Renders a bright yellow 3D sphere helper indicating the sun's position in the sky, and draws a ray pointing to the center of the scene bounding box.

### 10. Python & IfcOpenShell Tools Integration
* **IFC Diff**: Compare any two loaded IFC models to highlight added (Green), changed (Yellow), and deleted elements.
* **BCF Reader**: Parse and view BIM Collaboration Format (.bcf) issues, viewpoints, comments, and screenshots.
* **IFC Clash**: Detect structural geometric collisions between or within loaded models with custom tolerances, select and fly to clashed components, and export results to BCF.
* **IFC Convert**: Convert loaded IFC models to formats like GLB, OBJ, DAE, STEP, or IGES on the backend.
* **IFC CSV (ifccsv)**: Extract selected IFC attributes and properties into a custom downloadable CSV. Choose a class filter, select parameters from a dropdown, add them to columns, and download structured IFC spreadsheets.
* **Dropdown Selection**: Rather than separate file uploads, all command-line tools (Diff, Clash, Convert) dynamically run directly on the models already loaded in the viewer.

### 11. 5D BOQ & Price Unit Analysis (Indonesian AHSP)
* **Standard Catalog Ingestion**: Synchronized local catalog ingestion of `AHSP BM` and `AHSP SNI` standards, with a source catalog dropdown filter.
* **Robust File Parsing**: Supports importing both flat object database dumps and nested analysis array JSON schemas (resolving empty details issues).
* **Flat CSV Import & Export**: Export and import entire price unit analysis definitions in a flat, spreadsheet-compatible CSV format.
* **Resource Rates Editor**: Lists Labor, Equipment, and Material. CSV and JSON exports include unpriced resources at `0`; importing a blank CSV price or a missing or null JSON price saves it as `0`.
* **Mappings & Rules Target Synchronization**: Rules target column dynamically displays matching analysis codes alongside WBS classification codes, with safe form selection.
* **Interactive Breakdown Editor**: Edit coefficients and waste factors inline inside the breakdown details table with automatic database saving, or add and delete resource rows instantly.

### 12. AI Assistant

Use the AI Assistant to inspect model properties, select elements, or control visibility. Choose a built-in provider or select **OpenAI Compatible** to connect to a local or hosted Chat Completions endpoint.

1. Enter the **API Base URL**, such as `http://localhost:1234/v1`. Do not include `/chat/completions`; BIM BAM appends it.
2. Enter the **Model ID** exactly as the provider lists it.
3. Enter an **API Key** only if the provider requires one. BIM BAM does not save the key for this provider.

Choose a model that supports function calling to use the BIM tools. Prompts and tool results are sent to the selected endpoint, so use a provider you trust with your model data. Custom endpoints are available from the local BIM BAM UI.

---

## 📁 Project Structure

```text
├── lib/
│   └── xeokit/
│       ├── web-ifc.wasm               # Client WebAssembly IFC parser
│       └── xeokit-sdk.min.es.js       # Core Xeokit SDK build
├── public/
│   ├── Duplex.ifc                     # Default demo model (Duplex house)
│   ├── IfcOpenHouse2x3.ifc            # Secondary demo model (Open house)
│   └── lib/                           # Place custom static assets here
├── uploads/                           # Backend folder for transient IFC uploads (git-ignored)
│   └── .gitkeep
├── scratch/                           # Diagnostic and helper scripts
│   ├── check-exports.mjs
│   └── inspect-exports.mjs
├── index.html                         # Client UI markup structure
├── main.js                            # Frontend application coordinator
├── ai-agent.js                        # AI Assistant UI and BIM tools
├── style.css                          # stylesheet
├── server.cjs                         # Express backend and conversion APIs
├── db.cjs                             # SQLite schema and data access
├── electron-main.cjs                  # Windows desktop entry point
├── vite.config.js                     # Vite proxy & server configuration
├── verify-p2.mjs                      # Playwright automated integration tests
├── .gitignore                         # Configured git ignore definitions
└── package.json                       # Scripts, dependencies, and configuration
```

---

## 🛠️ Getting Started

### Prerequisites
* [Node.js](https://nodejs.org/) 24 LTS recommended for development and packaging. The backend uses `node:sqlite`.
* A modern web browser supporting WebGL2 and WebAssembly for browser use.
* For Python-backed IFC tools only: Python 3.10+ with `ifcopenshell`, `numpy`, `shapely`, `ifcdiff`, and `ifcclash`. Update the interpreter path in `server.cjs` to match your environment.

### Installation
1. Clone this repository to your local machine:
   ```bash
   git clone https://github.com/yaditio/BIM-BAM
   cd bim-bam
   ```
2. Install npm dependencies:
   ```bash
   npm install
   ```

### Running the Application
To run the frontend and backend concurrently in development mode:
```bash
npm run dev
```

* The **Vite Frontend Server** runs at `http://localhost:3000`.
* The **Express Backend Server** runs at `http://localhost:5000` (API calls are proxied automatically).

Open your browser to [http://localhost:3000](http://localhost:3000) to start using the app. Use `npm run desktop:dev` to develop in Electron instead.

### Building the Portable Windows Executable

On Windows x64, run `npm run desktop:build` from the project directory. The portable executable is written to `dist_desktop/BIM BAM <version>.exe`.

If Electron Builder cannot download Electron but `node_modules/electron/dist` already contains the Windows x64 runtime, reuse it:

```powershell
npm run build
npx --no-install electron-builder --win portable --x64 --config.electronDist=node_modules/electron/dist
```

Electron Builder may still need internet access to download Windows packaging tools on the first build.

---

## 🧪 Running Automated Tests
The repository includes a comprehensive Playwright test script (`verify-p2.mjs`) to validate frontend features, viewer status, QTO modal exports, measurements, multi-model loading, georeference states, and Cesium globe switches.

1. Ensure the development server is running on port 3000.
2. Run the test command:
   ```bash
   node verify-p2.mjs
   ```

---

## 📄 License
This project is licensed under the GNU Affero General Public License v3.0 (AGPLv3). See [LICENSE](LICENSE) for details.

### ahs-id catalog data

Bundled data: [ahs-id](https://github.com/rachmad-jenss/ahs-id), commit 0b1d16898bdf37296a64cd7e7e3a34c41de88662, copyright Rahmad J E. N. S. S., MIT license (see ahs-id-data/LICENSE). Import is additive and transactional; existing data is retained and an existing database is backed up before migration. Regional datasets, Jakarta HSP prices and Cipta Karya reference prices are included as unverified reference data and may be illustrative or outdated. Select the relevant reference region; verify prices and coefficients before relying on estimates. Unambiguous exact name, category and unit matches share available prices within the same region, including existing app prices; conflicting values are not copied. Unresolved coefficients and prices require review. Upstream HSP totals and reference material are bundled but not treated as complete regional estimates.

Run importer checks with `node test-ahs-id.cjs`.
