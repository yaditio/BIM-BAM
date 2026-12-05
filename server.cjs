const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { exec, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const db = require('./db.cjs');

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Ensure uploads directory exists
const uploadDir = path.join(process.env.BIM_BAM_DATA_DIR || __dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// CSV helper functions
const escapeCsv = (val) => {
  if (val === null || val === undefined) return "";
  const str = String(val);
  if (str.includes(",") || str.includes("\"") || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

const parseCsvLine = (line) => {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
};

// Multer config for file upload
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 100 * 1024 * 1024 } // 100MB limit
});

// Endpoint to read local companion files (e.g. .mtl) when running locally/desktop
app.get('/api/local-file', (req, res) => {
  const filePath = req.query.path;
  if (!filePath) {
    return res.status(400).json({ error: 'Missing path parameter' });
  }
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return res.status(404).json({ error: 'File not found' });
  }
  res.sendFile(resolved);
});

// Endpoint for IFC to XKT conversion
app.post('/api/convert', upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const inputFilePath = req.file.path;
  const uniqueName = path.parse(req.file.filename).name;
  const outputFilePath = path.join(uploadDir, `${uniqueName}.xkt`);

  // Path to convert2xkt.js script
  let converterScript = path.join(__dirname, 'node_modules', '@xeokit', 'xeokit-convert', 'convert2xkt.js');
  // Support running inside Electron packaged ASAR archive by pointing to the unpacked location
  if (converterScript.includes('app.asar') && !converterScript.includes('app.asar.unpacked')) {
    converterScript = converterScript.replace('app.asar', 'app.asar.unpacked');
  }

  const command = `node "${converterScript}" -s "${inputFilePath}" -f ifc -o "${outputFilePath}" -l`;

  console.log(`[Server] Running command: ${command}`);

  exec(command, { maxBuffer: 1024 * 1024 * 10 }, (error, stdout, stderr) => {
    console.log('[Converter stdout]:', stdout);
    if (stderr) console.error('[Converter stderr]:', stderr);

    // Clean up input file immediately
    try {
      fs.unlinkSync(inputFilePath);
    } catch (e) {
      console.error('Error cleaning up input file:', e);
    }

    if (error) {
      console.error('Conversion failed:', error);
      return res.status(500).json({
        error: 'Conversion failed',
        details: error.message,
        stdout,
        stderr
      });
    }

    // Check if output file exists
    if (!fs.existsSync(outputFilePath)) {
      return res.status(500).json({ error: 'Conversion succeeded but output file was not found' });
    }

    // Set headers and send file
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(req.file.originalname)}.xkt"`);

    const fileStream = fs.createReadStream(outputFilePath);
    fileStream.pipe(res);

    fileStream.on('close', () => {
      // Clean up output file after streaming is finished
      try {
        fs.unlinkSync(outputFilePath);
        console.log('[Server] Cleaned up temporary files.');
      } catch (e) {
        console.error('Error cleaning up output file:', e);
      }
    });

    fileStream.on('error', (streamErr) => {
      console.error('Stream error:', streamErr);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Streaming failed' });
      }
    });
  });
});

// Ensure bcf_snapshots directory exists
const bcfSnapshotsDir = path.join(uploadDir, 'bcf_snapshots');
if (!fs.existsSync(bcfSnapshotsDir)) {
  fs.mkdirSync(bcfSnapshotsDir, { recursive: true });
}
app.use('/uploads/bcf_snapshots', express.static(bcfSnapshotsDir));

// Multer upload fields helper
const cpUpload = upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'oldFile', maxCount: 1 },
  { name: 'newFile', maxCount: 1 },
  { name: 'fileA', maxCount: 1 },
  { name: 'fileB', maxCount: 1 }
]);

// Python command configuration
const pythonExec = `"C:\\Users\\tio\\.conda\\envs\\python310\\python.exe"`;
const toolsScript = path.join(__dirname, 'ifc_tools.py');

function safeJsonParse(outputStr) {
  if (!outputStr) throw new Error("Empty output");
  const jsonStart = outputStr.indexOf('{');
  const jsonEnd = outputStr.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd >= jsonStart) {
    return JSON.parse(outputStr.substring(jsonStart, jsonEnd + 1));
  }
  return JSON.parse(outputStr.trim());
}

// 1. IFC Diff
app.post('/api/python/ifcdiff', cpUpload, (req, res) => {
  const files = req.files;
  if (!files || !files.oldFile || !files.newFile) {
    return res.status(400).json({ error: 'Both oldFile and newFile are required' });
  }

  const oldPath = files.oldFile[0].path;
  const newPath = files.newFile[0].path;

  const command = `${pythonExec} "${toolsScript}" diff "${oldPath}" "${newPath}"`;
  console.log(`[Server] Running: ${command}`);

  exec(command, { maxBuffer: 1024 * 1024 * 10 }, (error, stdout, stderr) => {
    // clean up files
    try { fs.unlinkSync(oldPath); } catch (e) { }
    try { fs.unlinkSync(newPath); } catch (e) { }

    if (error) {
      console.error('[Server] Diff failed:', error, stderr);
      return res.status(500).json({ error: 'IFC Diff failed', details: error.message, stderr });
    }

    try {
      const result = safeJsonParse(stdout);
      if (result.success === false) {
        return res.status(500).json({ error: result.error || 'IFC Diff failed', stdout });
      }
      res.json(result);
    } catch (e) {
      console.error('[Server] Failed to parse diff stdout:', stdout);
      res.status(500).json({ error: 'Failed to parse diff output', stdout });
    }
  });
});

// 2. BCF Reader
app.post('/api/python/bcf-reader', cpUpload, (req, res) => {
  const files = req.files;
  const file = (files && files.file) ? files.file[0] : null;
  if (!file) {
    return res.status(400).json({ error: 'BCF file is required' });
  }

  const bcfPath = file.path;
  const command = `${pythonExec} "${toolsScript}" bcf-read "${bcfPath}" "${bcfSnapshotsDir}"`;
  console.log(`[Server] Running: ${command}`);

  exec(command, { maxBuffer: 1024 * 1024 * 10 }, (error, stdout, stderr) => {
    // clean up file
    try { fs.unlinkSync(bcfPath); } catch (e) { }

    if (error) {
      console.error('[Server] BCF read failed:', error, stderr);
      return res.status(500).json({ error: 'BCF read failed', details: error.message, stderr });
    }

    try {
      const result = safeJsonParse(stdout);
      res.json(result);
    } catch (e) {
      console.error('[Server] Failed to parse BCF stdout:', stdout);
      res.status(500).json({ error: 'Failed to parse BCF output', stdout });
    }
  });
});

// 3. IFC Clash
app.post('/api/python/ifcclash', cpUpload, (req, res) => {
  const files = req.files;
  const fileA = (files && files.fileA) ? files.fileA[0] : null;
  const fileB = (files && files.fileB) ? files.fileB[0] : null;
  const tolerance = req.body.tolerance || 0.0;

  if (!fileA) {
    return res.status(400).json({ error: 'At least fileA is required' });
  }

  const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
  const outputBcfName = `clash_result-${uniqueSuffix}.bcf`;
  const outputBcfPath = path.join(uploadDir, outputBcfName);

  const fileAPath = fileA.path;
  let fileBPathArg = '';
  if (fileB) {
    fileBPathArg = `"${fileB.path}"`;
  }

  const command = `${pythonExec} "${toolsScript}" clash "${fileAPath}" ${fileBPathArg} --tolerance ${tolerance} --output "${outputBcfPath}"`;
  console.log(`[Server] Running: ${command}`);

  exec(command, { maxBuffer: 1024 * 1024 * 10 }, (error, stdout, stderr) => {
    // clean up uploaded input files
    try { fs.unlinkSync(fileAPath); } catch (e) { }
    if (fileB) {
      try { fs.unlinkSync(fileB.path); } catch (e) { }
    }

    if (error) {
      console.error('[Server] Clash failed:', error, stderr);
      try { fs.unlinkSync(outputBcfPath); } catch (e) { }
      return res.status(500).json({ error: 'Clash detection failed', details: error.message, stderr });
    }

    try {
      const result = safeJsonParse(stdout);
      result.downloadUrl = `/api/python/download?file=${outputBcfName}`;
      res.json(result);
    } catch (e) {
      console.error('[Server] Failed to parse clash stdout:', stdout);
      try { fs.unlinkSync(outputBcfPath); } catch (e) { }
      res.status(500).json({ error: 'Failed to parse clash output', stdout });
    }
  });
});

// 4. BCF Download Endpoint
app.get('/api/python/download', (req, res) => {
  const fileName = req.query.file;
  if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
    return res.status(400).json({ error: 'Invalid file name' });
  }
  const filePath = path.join(uploadDir, fileName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  res.download(filePath, fileName, (err) => {
    try {
      fs.unlinkSync(filePath);
      console.log(`[Server] Cleaned up clash result file: ${fileName}`);
    } catch (e) {
      console.error(`[Server] Failed to delete file ${fileName}:`, e);
    }
  });
});

// 5. IFC Convert
app.post('/api/python/ifcconvert', cpUpload, (req, res) => {
  const files = req.files;
  const file = (files && files.file) ? files.file[0] : null;
  const format = req.body.format || 'glb';

  if (!file) {
    return res.status(400).json({ error: 'IFC file is required' });
  }

  const validFormats = ['obj', 'dae', 'glb', 'stp', 'igs'];
  if (!validFormats.includes(format)) {
    try { fs.unlinkSync(file.path); } catch (e) { }
    return res.status(400).json({ error: `Invalid format. Must be one of: ${validFormats.join(', ')}` });
  }

  const inputFilePath = file.path;
  const uniqueName = path.parse(file.filename).name;
  const outputFilePath = path.join(uploadDir, `${uniqueName}.${format}`);
  const ifcConvertPath = path.join(__dirname, 'lib', 'ifcopenshell', 'IfcConvert.exe');

  const command = `"${ifcConvertPath}" "${inputFilePath}" "${outputFilePath}"`;
  console.log(`[Server] Running: ${command}`);

  exec(command, { maxBuffer: 1024 * 1024 * 10 }, (error, stdout, stderr) => {
    try { fs.unlinkSync(inputFilePath); } catch (e) { }

    if (error) {
      console.error('[Server] IfcConvert failed:', error, stderr);
      try { fs.unlinkSync(outputFilePath); } catch (e) { }
      return res.status(500).json({ error: 'IFC Conversion failed', details: error.message, stderr });
    }

    if (!fs.existsSync(outputFilePath)) {
      return res.status(500).json({ error: 'Conversion succeeded but output file was not found' });
    }

    res.setHeader('Content-Type', 'application/octet-stream');
    const origBase = path.parse(file.originalname).name;
    res.setHeader('Content-Disposition', `attachment; filename="${origBase}.${format}"`);

    const fileStream = fs.createReadStream(outputFilePath);
    fileStream.pipe(res);

    fileStream.on('close', () => {
      try {
        fs.unlinkSync(outputFilePath);
      } catch (e) { }
    });

    fileStream.on('error', (streamErr) => {
      console.error('IfcConvert stream error:', streamErr);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Streaming failed' });
      }
    });
  });
});

// 6. RVT to IFC converter using DataDrivenConstruction cad2data pipeline (DDC_CONVERTER_Revit2IFC)
function resolveDdcRevit2IfcExe(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  const cleanPath = inputPath.trim().replace(/^["']|["']$/g, '');
  if (!cleanPath) return null;

  try {
    if (!fs.existsSync(cleanPath)) return null;
    const stat = fs.statSync(cleanPath);

    if (stat.isFile()) {
      if (path.extname(cleanPath).toLowerCase() === '.exe') {
        return cleanPath;
      }
      return null;
    }

    if (stat.isDirectory()) {
      // 1. Direct or known relative paths from GitHub / npm distribution
      const directCandidates = [
        path.join(cleanPath, 'RVT2IFCconverter.exe'),
        path.join(cleanPath, 'DDC_REVIT2IFC_CONVERTER', 'RVT2IFCconverter.exe'),
        path.join(cleanPath, 'DDC_CONVERTER_Revit2IFC', 'DDC_REVIT2IFC_CONVERTER', 'RVT2IFCconverter.exe'),
        path.join(cleanPath, 'DDC_WINDOWS_Converters', 'DDC_CONVERTER_Revit2IFC', 'DDC_REVIT2IFC_CONVERTER', 'RVT2IFCconverter.exe'),
        path.join(cleanPath, 'DDC_CONVERTER_Revit2IFC.exe'),
        path.join(cleanPath, 'rvt2ifc.exe')
      ];

      for (const cand of directCandidates) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return cand;
        }
      }

      // 2. Search up to 3 levels deep for RVT2IFCconverter.exe
      const findExeInDir = (dir, depth = 0) => {
        if (depth > 3) return null;
        try {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isFile() && /rvt2ifc|revit2ifc/i.test(entry.name) && entry.name.toLowerCase().endsWith('.exe')) {
              return full;
            }
          }
          for (const entry of entries) {
            if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
              const found = findExeInDir(path.join(dir, entry.name), depth + 1);
              if (found) return found;
            }
          }
        } catch (e) {}
        return null;
      };

      const found = findExeInDir(cleanPath);
      if (found) return found;
    }
  } catch (err) {
    console.error('[Server] Error resolving DDC converter exe:', err);
  }
  return null;
}

// Check / validate DDC Converter path
app.post('/api/check-ddc-path', (req, res) => {
  const inputPath = req.body && req.body.path;
  if (!inputPath) {
    return res.status(400).json({ valid: false, error: 'Path is required' });
  }

  const exePath = resolveDdcRevit2IfcExe(inputPath);
  if (!exePath) {
    return res.status(404).json({
      valid: false,
      error: 'RVT2IFC converter executable not found in specified directory or path.'
    });
  }

  res.json({
    valid: true,
    exePath: exePath,
    exeName: path.basename(exePath)
  });
});

// Convert RVT to IFC using DDC pipeline (DDC_CONVERTER_Revit2IFC)
app.post('/api/convert-rvt', upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const converterPath = req.body.converterPath;
  const ifcVersion = req.body.ifcVersion;
  const originalInputPath = req.file.path;
  const originalName = req.file.originalname;

  const resolvedExe = resolveDdcRevit2IfcExe(converterPath);
  if (!resolvedExe) {
    try { fs.unlinkSync(originalInputPath); } catch (e) {}
    return res.status(400).json({
      error: 'DDC RVT2IFC converter executable not found. Please set a valid directory or .exe path in the ribbon card.'
    });
  }

  // Use C:/temp if available to guarantee zero spaces in paths for CLI parsers
  let tempDir = uploadDir;
  try {
    if (!fs.existsSync('C:/temp')) {
      fs.mkdirSync('C:/temp', { recursive: true });
    }
    tempDir = 'C:/temp';
  } catch (e) {}

  const uniqueId = 'conv_' + Date.now() + '_' + Math.round(Math.random() * 1e6);
  const stagedRvtPath = path.join(tempDir, `${uniqueId}.rvt`);
  const stagedIfcPath = path.join(tempDir, `${uniqueId}.ifc`);

  try {
    fs.copyFileSync(originalInputPath, stagedRvtPath);
    try { fs.unlinkSync(originalInputPath); } catch (e) {}
  } catch (err) {
    console.warn('[Server] Could not stage to C:/temp, fallback to uploadDir');
  }

  const inputFilePath = fs.existsSync(stagedRvtPath) ? stagedRvtPath : originalInputPath;
  const outputFilePath = fs.existsSync(stagedRvtPath) ? stagedIfcPath : path.join(uploadDir, `${uniqueId}.ifc`);
  const exeDir = path.dirname(resolvedExe);

  // Command syntax according to DDC documentation:
  // RVT2IFCconverter.exe <input.rvt> [<output.ifc>] [config="..."]
  const args = [inputFilePath, outputFilePath];
  if (ifcVersion && ifcVersion !== 'default') {
    if (ifcVersion === '4x3') {
      args.push('config="FileVersion=ifc4x3"');
    } else if (ifcVersion === '2x3') {
      args.push('config="FileVersion=ifc2x3"');
    } else if (ifcVersion === '4') {
      args.push('config="FileVersion=ifc4"');
    }
  }

  const env = {
    ...process.env,
    PATH: `${exeDir};${path.join(exeDir, 'datadrivenlibs')};${process.env.PATH || ''}`
  };

  console.log(`[Server] Running DDC RVT2IFC converter: "${resolvedExe}" ${args.join(' ')}`);

  execFile(resolvedExe, args, { cwd: exeDir, env, maxBuffer: 100 * 1024 * 1024, timeout: 600000 }, (error, stdout, stderr) => {
    console.log('[DDC stdout]:', stdout);
    if (stderr) console.warn('[DDC stderr]:', stderr);

    // Clean up temporary input file
    try { fs.unlinkSync(inputFilePath); } catch (e) {}

    let finalIfcPath = outputFilePath;
    if (!fs.existsSync(finalIfcPath) || fs.statSync(finalIfcPath).size === 0) {
      // Fallback check: check if it output next to input or with .ifc extension
      const sideIfc = inputFilePath.replace(/\.[^/.]+$/, '.ifc');
      if (fs.existsSync(sideIfc) && fs.statSync(sideIfc).size > 0) {
        finalIfcPath = sideIfc;
      }
    }

    if (!fs.existsSync(finalIfcPath) || fs.statSync(finalIfcPath).size === 0) {
      console.error('[Server] DDC conversion failed or output IFC empty:', error || 'No output file');
      return res.status(500).json({
        error: 'RVT to IFC conversion failed',
        details: (error ? error.message : 'Output IFC file not generated'),
        stdout,
        stderr
      });
    }

    const ifcFilename = path.parse(originalName).name + '.ifc';
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${ifcFilename}"`);
    res.setHeader('X-Filename', ifcFilename);

    const fileStream = fs.createReadStream(finalIfcPath);
    fileStream.pipe(res);

    fileStream.on('close', () => {
      try {
        fs.unlinkSync(finalIfcPath);
        console.log('[Server] Cleaned up temporary converted IFC file.');
      } catch (e) {}
    });

    fileStream.on('error', (streamErr) => {
      console.error('[Server] Stream error:', streamErr);
    });
  });
});

// Serve static frontend assets in production desktop mode if dist folder exists
const distPath = path.join(__dirname, 'dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(distPath, 'index.html'));
  });
  console.log(`[Server] Serving static files from: ${distPath}`);
}


// --- AI Agent Chat Endpoint ---
app.post('/api/ai/chat', async (req, res) => {
  const { provider, apiKey, messages, tools, model, baseURL } = req.body;
  const compatible = provider === 'openai-compatible';
  let endpoint;

  if (compatible) {
    // Custom destinations are only available to the local BIM BAM UI.
    const localOrigin = `http://${req.headers.host}`;
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '') ||
        (req.headers.origin !== localOrigin && !(req.headers.origin === 'http://localhost:3000' && req.headers.host === 'localhost:5000'))) {
      return res.status(403).json({ error: 'Custom providers require the local BIM BAM UI.' });
    }
    endpoint = typeof baseURL === 'string' ? URL.parse(baseURL.trim()) : null;
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        typeof model !== 'string' || !model.trim() || (apiKey != null && typeof apiKey !== 'string')) {
      return res.status(400).json({ error: 'Enter an HTTP(S) API Base URL and a Model ID.' });
    }
  }

  if (!apiKey && !compatible && provider !== 'ollama') {
    return res.status(400).json({ error: 'API key is required' });
  }

  try {
    if (provider === 'gemini') {
      const { GoogleGenAI } = require('@google/genai');
      const ai = new GoogleGenAI({ apiKey });

      const contents = messages.map(msg => {
        const role = msg.role === 'assistant' ? 'model' : msg.role;
        
        if (msg.tool_calls) {
          return {
            role: 'model',
            parts: msg.tool_calls.map(tc => ({
              functionCall: {
                name: tc.function.name,
                args: JSON.parse(tc.function.arguments)
              }
            }))
          };
        }
        
        if (msg.role === 'tool') {
          return {
            role: 'user',
            parts: [{
              functionResponse: {
                name: msg.name,
                response: { result: msg.content }
              }
            }]
          };
        }

        return {
          role,
          parts: [{ text: msg.content || '' }]
        };
      });

      const functionDeclarations = tools.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters
      }));

      const config = {};
      if (functionDeclarations.length > 0) {
        config.tools = [{ functionDeclarations }];
      }

      console.log(`[Server] Requesting Gemini with ${contents.length} messages`);
      const response = await ai.models.generateContent({
        model: 'gemini-2.0-flash',
        contents,
        config
      });

      const candidate = response.candidates?.[0];
      const part = candidate?.content?.parts?.[0];

      if (part && part.functionCall) {
        return res.json({
          tool_calls: [{
            id: 'call_' + Date.now(),
            type: 'function',
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args)
            }
          }]
        });
      }

      return res.json({
        content: response.text || ''
      });

    } else if (provider === 'openai' || compatible) {
      const formattedMessages = messages.map(msg => {
        const formatted = { role: msg.role, content: msg.content };
        if (msg.tool_calls) formatted.tool_calls = msg.tool_calls;
        if (msg.tool_call_id) formatted.tool_call_id = msg.tool_call_id;
        if (msg.name) formatted.name = msg.name;
        return formatted;
      });

      const formattedTools = tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }));

      const payload = {
        model: compatible ? model.trim() : 'gpt-4o-mini',
        messages: formattedMessages,
        tools: formattedTools.length > 0 ? formattedTools : undefined
      };
      let chatCompletion;
      if (compatible) {
        endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/chat/completions`;
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: AbortSignal.timeout(120_000)
        });
        if (!response.ok) return res.status(502).json({ error: `Compatible provider returned HTTP ${response.status}.` });
        chatCompletion = await response.json();
      } else {
        const { OpenAI } = require('openai');
        chatCompletion = await new OpenAI({ apiKey }).chat.completions.create(payload);
      }

      const choice = chatCompletion.choices?.[0];
      if (!choice?.message) return res.status(502).json({ error: 'Provider returned no chat message.' });
      return res.json({
        content: choice.message.content || '',
        tool_calls: choice.message.tool_calls || null
      });

    } else if (provider === 'anthropic') {
      const { Anthropic } = require('@anthropic-ai/sdk');
      const anthropic = new Anthropic({ apiKey });

      let systemMessage = '';
      const formattedMessages = [];

      messages.forEach(msg => {
        if (msg.role === 'system') {
          systemMessage = msg.content;
          return;
        }

        if (msg.role === 'assistant' && msg.tool_calls) {
          formattedMessages.push({
            role: 'assistant',
            content: [
              ...(msg.content ? [{ type: 'text', text: msg.content }] : []),
              ...msg.tool_calls.map(tc => ({
                type: 'tool_use',
                id: tc.id,
                name: tc.function.name,
                input: JSON.parse(tc.function.arguments)
              }))
            ]
          });
          return;
        }

        if (msg.role === 'tool') {
          formattedMessages.push({
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: msg.tool_call_id,
              content: msg.content
            }]
          });
          return;
        }

        formattedMessages.push({
          role: msg.role === 'assistant' ? 'assistant' : 'user',
          content: msg.content || ''
        });
      });

      const formattedTools = tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters
      }));

      console.log(`[Server] Requesting Anthropic with ${formattedMessages.length} messages`);
      const response = await anthropic.messages.create({
        model: 'claude-3-5-haiku-20241022',
        max_tokens: 1024,
        system: systemMessage || undefined,
        messages: formattedMessages,
        tools: formattedTools.length > 0 ? formattedTools : undefined
      });

      let textContent = '';
      const toolCalls = [];

      response.content.forEach(part => {
        if (part.type === 'text') {
          textContent += part.text;
        } else if (part.type === 'tool_use') {
          toolCalls.push({
            id: part.id,
            type: 'function',
            function: {
              name: part.name,
              arguments: JSON.stringify(part.input)
            }
          });
        }
      });

      return res.json({
        content: textContent,
        tool_calls: toolCalls.length > 0 ? toolCalls : null
      });

    } else if (provider === 'ollama') {
      const { default: ollama } = await import('ollama');
      
      const formattedMessages = messages.map(msg => {
        const formatted = { role: msg.role, content: msg.content || '' };
        if (msg.tool_calls) {
          formatted.tool_calls = msg.tool_calls.map(tc => ({
            function: {
              name: tc.function.name,
              arguments: typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments
            }
          }));
        }
        if (msg.name) {
          formatted.name = msg.name;
        }
        return formatted;
      });

      const formattedTools = tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }));

      console.log(`[Server] Requesting Ollama with model ${req.body.model} and ${formattedMessages.length} messages`);
      const response = await ollama.chat({
        model: req.body.model,
        messages: formattedMessages,
        tools: formattedTools.length > 0 ? formattedTools : undefined
      });

      const message = response.message;
      let toolCalls = null;
      if (message.tool_calls && message.tool_calls.length > 0) {
        toolCalls = message.tool_calls.map((call, idx) => ({
          id: call.id || `call_ollama_${Date.now()}_${idx}`,
          type: 'function',
          function: {
            name: call.function.name,
            arguments: typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments)
          }
        }));
      } else {
        try {
          const contentText = message.content || '';
          const regex = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/gi;
          let match;
          const extractedCalls = [];
          
          while ((match = regex.exec(contentText)) !== null) {
            try {
              const parsed = JSON.parse(match[1].trim());
              if (parsed.name && parsed.arguments) {
                extractedCalls.push({
                  id: `call_ollama_${Date.now()}_${extractedCalls.length}`,
                  type: 'function',
                  function: {
                    name: parsed.name,
                    arguments: typeof parsed.arguments === 'string' ? parsed.arguments : JSON.stringify(parsed.arguments)
                  }
                });
              }
            } catch (e) {
              // Ignore invalid JSON chunks inside markdown
            }
          }

          // If no markdown blocks matched, try parsing the whole trimmed content
          if (extractedCalls.length === 0) {
            const contentTrimmed = contentText.trim();
            if (contentTrimmed.startsWith('{') && contentTrimmed.endsWith('}')) {
              const parsed = JSON.parse(contentTrimmed);
              if (parsed.name && parsed.arguments) {
                extractedCalls.push({
                  id: `call_ollama_${Date.now()}_0`,
                  type: 'function',
                  function: {
                    name: parsed.name,
                    arguments: typeof parsed.arguments === 'string' ? parsed.arguments : JSON.stringify(parsed.arguments)
                  }
                });
              }
            }
          }

          if (extractedCalls.length > 0) {
            toolCalls = extractedCalls;
          }
        } catch (e) {
          // Ignore parse errors, treat as regular message content
        }
      }

      return res.json({
        content: toolCalls ? '' : (message.content || ''),
        tool_calls: toolCalls
      });

    } else {
      return res.status(400).json({ error: 'Unsupported provider: ' + provider });
    }
  } catch (err) {
    console.error('[Server] AI Chat failed:', err);
    res.status(500).json({ error: err.message || 'AI Chat failed' });
  }
});

// --- 5D BIM BOQ & AHSP Estimating Endpoints ---

// Helper to safely evaluate mathematical expressions for the Rule Engine
function evaluateExpression(expression, context) {
  // Allow variables in context, numbers, and basic math operators
  const allowedTokens = ['volume', 'area', 'surface_area', 'length', 'count', 'val', 'x', '\\d+', '\\.', '\\+', '\\-', '\\*', '\\/', '\\(', '\\)', '\\s+'];
  const cleanRegex = new RegExp(`^(${allowedTokens.join('|')})+$`, 'i');
  
  const sanitized = expression.trim();
  if (!cleanRegex.test(sanitized)) {
    console.warn(`[Rule Engine] Rejected unsafe/invalid expression: ${expression}`);
    return 0;
  }
  
  let evalStr = sanitized;
  const vars = {
    volume: context.volume || 0.0,
    area: context.area || 0.0,
    surface_area: context.surface_area || 0.0,
    length: context.length || 0.0,
    count: context.count || 1
  };
  
  for (const [key, val] of Object.entries(vars)) {
    const varRegex = new RegExp(`\\b${key}\\b`, 'gi');
    evalStr = evalStr.replace(varRegex, String(val));
  }
  
  try {
    const calc = new Function(`return (${evalStr});`);
    const result = calc();
    return isNaN(result) ? 0 : result;
  } catch (e) {
    console.error(`[Rule Engine] Error evaluating expression: ${expression} (evalStr: ${evalStr})`, e);
    return 0;
  }
}

// 1. Projects
app.get('/api/projects', (req, res) => {
  try {
    const projects = db.query("SELECT * FROM projects ORDER BY created_at DESC");
    res.json(projects);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/projects', (req, res) => {
  try {
    const { id, name, description } = req.body;
    const projId = id || 'model-' + Date.now();
    db.run("INSERT INTO projects (id, name, description) VALUES (?, ?, ?)", [projId, name || projId, description || '']);
    res.json({ success: true, id: projId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 2. Project elements (bulk input and retrieval)
app.post('/api/projects/:id/elements', (req, res) => {
  const projectId = req.params.id;
  const { elements } = req.body;
  if (!elements || !Array.isArray(elements)) {
    return res.status(400).json({ error: 'Elements array required' });
  }
  try {
    // Ensure project exists
    const proj = db.get("SELECT id FROM projects WHERE id = ?", [projectId]);
    if (!proj) {
      db.run("INSERT INTO projects (id, name, description) VALUES (?, ?, ?)", [projectId, projectId, 'Uploaded Project']);
    }

    db.transaction(() => {
      // Clear existing elements for this project first
      db.run("DELETE FROM ifc_elements WHERE project_id = ?", [projectId]);
      
      const insert = db.db.prepare(`
        INSERT OR REPLACE INTO ifc_elements (id, project_id, global_id, ifc_type, name, storey, zone, material, volume, area, surface_area, length, count, properties)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      
      for (const el of elements) {
        insert.run(
          el.id,
          projectId,
          el.globalId,
          el.ifcType,
          el.name || '',
          el.storey || '',
          el.zone || '',
          el.material || '',
          el.volume || 0.0,
          el.area || 0.0,
          el.surfaceArea || 0.0,
          el.length || 0.0,
          el.count || 1,
          JSON.stringify(el.properties || {})
        );
      }
    });
    res.json({ success: true, count: elements.length });
  } catch (e) {
    console.error('[Server] Bulk insert failed:', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/projects/:id/elements', (req, res) => {
  try {
    const elements = db.query("SELECT * FROM ifc_elements WHERE project_id = ?", [req.params.id]);
    // Parse properties back into objects
    elements.forEach(el => {
      if (el.properties) {
        try { el.properties = JSON.parse(el.properties); } catch (e) { el.properties = {}; }
      }
    });
    res.json(elements);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 3. Rules management
app.get('/api/rules', (req, res) => {
  try {
    const rules = db.query(`
      SELECT r.*, 
             COALESCE(a.description, c.description) as classification_desc, 
             c.unit as classification_unit, 
             COALESCE(a.code, r.classification_code) as analysis_code,
             COALESCE(a.classification_code, r.classification_code) as classification_display_code
      FROM rules r 
      LEFT JOIN ahsp_analyses a ON r.classification_code = a.code OR r.classification_code = a.classification_code
      LEFT JOIN classifications c ON COALESCE(a.classification_code, r.classification_code) = c.code
      ORDER BY r.priority DESC
    `);
    res.json(rules);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/rules', (req, res) => {
  try {
    const { id, rule_name, ifc_type, material_filter, classification_code, quantity_expression, priority } = req.body;
    const ruleId = id || 'R-' + Date.now();
    db.transaction(() => {
      db.run("INSERT OR IGNORE INTO classifications (code, description, unit, category) VALUES (?, ?, 'pcs', 'Imported')",
        [classification_code, rule_name]);
      db.run(`
        INSERT INTO rules (id, rule_name, ifc_type, material_filter, classification_code, quantity_expression, priority)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          rule_name=excluded.rule_name,
          ifc_type=excluded.ifc_type,
          material_filter=excluded.material_filter,
          classification_code=excluded.classification_code,
          quantity_expression=excluded.quantity_expression,
          priority=excluded.priority
      `, [ruleId, rule_name, ifc_type, material_filter || null, classification_code, quantity_expression, priority || 10]);
    });
    res.json({ success: true, id: ruleId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/rules/:id', (req, res) => {
  try {
    db.run("DELETE FROM rules WHERE id = ?", [req.params.id]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 4. Region Price adjustment & Regions
app.get('/api/regions', (req, res) => {
  try {
    const regions = db.query("SELECT * FROM regions");
    res.json(regions);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/resource-prices', (req, res) => {
  try {
    const regionId = req.query.regionId || 'R-JKT';
    const prices = db.query(`
      SELECT p.id, r.id as resource_id, r.category, r.description, r.unit, p.price as price
      FROM resources r
      LEFT JOIN resource_prices p ON r.id = p.resource_id AND p.region_id = ?
    `, [regionId]);
    res.json(prices);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/resource-prices/import', (req, res) => {
  const { region_id, rates } = req.body || {};
  if (typeof region_id !== 'string' || !Array.isArray(rates) || !rates.length) return res.status(400).json({ error: 'A region and non-empty rates array are required.' });
  try {
    if (!db.get('SELECT id FROM regions WHERE id = ?', [region_id])) return res.status(400).json({ error: 'Unknown region.' });
    const seen = new Set();
    for (const row of rates) {
      if (!row || typeof row.resource_id !== 'string' || !row.resource_id || typeof row.price !== 'number' || !Number.isFinite(row.price) || row.price < 0 || seen.has(row.resource_id)) return res.status(400).json({ error: 'Each resource must have a unique ID and a non-negative numeric price.' });
      if (!db.get('SELECT id FROM resources WHERE id = ?', [row.resource_id])) return res.status(400).json({ error: `Unknown resource: ${row.resource_id}` });
      seen.add(row.resource_id);
    }
    db.transaction(() => {
      for (const row of rates) db.run(`INSERT INTO resource_prices (id, resource_id, region_id, price, effective_date)
        VALUES (?, ?, ?, ?, date('now')) ON CONFLICT(resource_id, region_id) DO UPDATE SET price=excluded.price, effective_date=date('now')`,
        [`${region_id}-${row.resource_id}`, row.resource_id, region_id, row.price]);
    });
    res.json({ success: true, count: rates.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/resource-prices', (req, res) => {
  try {
    const { resource_id, region_id, price } = req.body;
    if (!resource_id || !region_id || typeof price !== "number" || !Number.isFinite(price) || price < 0) return res.status(400).json({ error: "A non-negative price and valid resource and region are required." });
    const priceId = `${region_id}-${resource_id}`;
    db.run(`
      INSERT INTO resource_prices (id, resource_id, region_id, price, effective_date)
      VALUES (?, ?, ?, ?, date('now'))
      ON CONFLICT(resource_id, region_id) DO UPDATE SET
        price=excluded.price,
        effective_date=date('now')
    `, [priceId, resource_id, region_id, price]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 5. AHSP analyses catalog
app.get('/api/ahsp', (req, res) => {
  try {
    const regionId = req.query.regionId || 'R-JKT';
    const analyses = db.query("SELECT * FROM ahsp_analyses");
    const details = db.query(`
      SELECT d.*, r.description, r.unit, CASE WHEN lower(trim(r.category)) = 'kg' THEN 'Material' ELSE r.category END AS category, p.price as price
      FROM ahsp_details d
      JOIN resources r ON d.resource_id = r.id
      LEFT JOIN resource_prices p ON r.id = p.resource_id AND p.region_id = ?
    `, [regionId]);
    const byAnalysis = new Map();
    for (const detail of details) {
      if (!byAnalysis.has(detail.ahsp_code)) byAnalysis.set(detail.ahsp_code, []);
      byAnalysis.get(detail.ahsp_code).push(detail);
    }
    res.json(analyses.map(ana => ({ ...ana, details: byAnalysis.get(ana.code) || [] })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Classifications list
app.get('/api/classifications', (req, res) => {
  try {
    const list = db.query("SELECT * FROM classifications");
    res.json(list);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Labor resources for 4D scheduling
app.get('/api/labor', (req, res) => {
  try {
    const labor = db.query("SELECT * FROM resources WHERE category = 'Labor' ORDER BY description ASC");
    res.json(labor);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 4D Schedules persistence
app.get('/api/4d/schedules', (req, res) => {
  try {
    const projectId = req.query.projectId || 'default';
    const row = db.get("SELECT data FROM schedules_4d WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1", [projectId]);
    if (row && row.data) {
      return res.json(JSON.parse(row.data));
    }
    res.json([]);
  } catch (e) {
    res.json([]);
  }
});

app.post('/api/4d/schedules', (req, res) => {
  try {
    const { projectId = 'default', schedules = [] } = req.body;
    db.run(
      "INSERT INTO schedules_4d (id, project_id, data, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=CURRENT_TIMESTAMP",
      [projectId, projectId, JSON.stringify(schedules)]
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 6. Automatic BOQ Generator
app.post('/api/projects/:id/boq/generate', (req, res) => {
  const projectId = req.params.id;
  const { regionId } = req.body;
  if (!regionId) return res.status(400).json({ error: 'Region ID required' });

  try {
    // 1. Fetch elements, rules, classifications
    const elements = db.query("SELECT * FROM ifc_elements WHERE project_id = ?", [projectId]);
    const overrides = db.query(`
      SELECT o.* FROM quantity_overrides o 
      JOIN ifc_elements e ON o.element_id = e.id 
      WHERE e.project_id = ?
    `, [projectId]);
    
    const rules = db.query("SELECT * FROM rules ORDER BY priority DESC");
    const classifications = db.query("SELECT * FROM classifications");
    const ahspAnalyses = db.query("SELECT * FROM ahsp_analyses");

    const classOverrides = db.query("SELECT * FROM classification_overrides WHERE project_id = ?", [projectId]);
    const classOverrideMap = {};
    for (const co of classOverrides) {
      classOverrideMap[co.element_id] = co.classification_code;
    }

    // Map overrides for easy lookup: element_id -> quantity_name -> override_value
    const overrideMap = {};
    for (const o of overrides) {
      if (!overrideMap[o.element_id]) overrideMap[o.element_id] = {};
      overrideMap[o.element_id][o.quantity_name] = o.override_value;
    }

    // 2. Accumulate quantities per classification code
    const boqAccumulator = {};
    const boqElementMappings = {}; // class_code -> Set of element GlobalIds
    const boqNameMap = {}; // class_code -> quantity_name

    for (const el of elements) {
      let props = {};
      try { props = JSON.parse(el.properties || '{}'); } catch(e) {}
      
      const context = {
        volume: el.volume,
        area: el.area,
        surface_area: el.surface_area,
        length: el.length,
        count: el.count,
        ...props
      };

      let activeQName = null;
      if (overrideMap[el.id]) {
        for (const [qName, oVal] of Object.entries(overrideMap[el.id])) {
          context[qName] = oVal;
          activeQName = qName;
          const qLower = qName.toLowerCase();
          if (qLower.includes('vol')) context.volume = oVal;
          if (qLower.includes('area') || qLower.includes('surf')) { context.area = oVal; context.surface_area = oVal; }
          if (qLower.includes('len') || qLower.includes('width') || qLower.includes('height')) context.length = oVal;
          if (qLower.includes('count') || qLower.includes('pcs') || qLower.includes('riser') || qLower.includes('no.')) context.count = oVal;
        }
      }

      const elTypeLower = (el.ifc_type_override || el.ifc_type).toLowerCase();
      const elMatLower = (el.material || '').toLowerCase();

      const overriddenCode = classOverrideMap[el.id] || classOverrideMap[el.global_id];
      if (overriddenCode) {
        const cleanCode = overriddenCode.replace(/^AHSP-/, '');
        const classification = classifications.find(c => c.code === cleanCode) || classifications.find(c => c.code === overriddenCode);
        const unit = (classification ? classification.unit : 'pcs').toLowerCase();
        
        let qty = 0;
        if (unit.includes('m³') || unit.includes('volume') || unit.includes('cub') || unit.includes('m3')) {
          qty = context.volume;
          if (!activeQName) activeQName = 'Volume';
        } else if (unit.includes('m²') || unit.includes('area') || unit.includes('sq') || unit.includes('m2')) {
          qty = context.surface_area || context.area;
          if (!activeQName) activeQName = 'Area';
        } else if (unit.includes('kg') || unit.includes('ton')) {
          if (cleanCode === 'A.4.1.2') {
            qty = context.volume * 100.0;
            if (!activeQName) activeQName = 'Volume';
          } else {
            qty = context.count;
            if (!activeQName) activeQName = 'Count';
          }
        } else if (unit === 'm' || unit.includes('meter') || unit.includes('length')) {
          qty = context.length;
          if (!activeQName) activeQName = 'Length';
        } else {
          qty = context.count;
          if (!activeQName) activeQName = 'Count';
        }
        
        if (qty > 0) {
          boqAccumulator[overriddenCode] = (boqAccumulator[overriddenCode] || 0) + qty;
          if (!boqElementMappings[overriddenCode]) boqElementMappings[overriddenCode] = new Set();
          boqElementMappings[overriddenCode].add(el.global_id);
          if (activeQName) boqNameMap[overriddenCode] = activeQName;
        }
      } else {
        const matchedRulesByCode = {};
        for (const rule of rules) {
          const ruleTypeLower = rule.ifc_type.toLowerCase();
          if (elTypeLower === ruleTypeLower || elTypeLower.startsWith(ruleTypeLower) || ruleTypeLower === 'all') {
            if (rule.material_filter && !elMatLower.includes(rule.material_filter.toLowerCase())) {
              continue;
            }
            
            const code = rule.classification_code;
            if (!matchedRulesByCode[code] || rule.priority > matchedRulesByCode[code].priority) {
              matchedRulesByCode[code] = rule;
            }
          }
        }

        for (const [code, rule] of Object.entries(matchedRulesByCode)) {
          const qty = evaluateExpression(rule.quantity_expression, context);
          if (qty > 0) {
            boqAccumulator[code] = (boqAccumulator[code] || 0) + qty;
            if (!boqElementMappings[code]) boqElementMappings[code] = new Set();
            boqElementMappings[code].add(el.global_id);
            if (activeQName) boqNameMap[code] = activeQName;
            else boqNameMap[code] = rule.quantity_expression || 'Volume';
          }
        }
      }
    }



    if (Object.keys(boqAccumulator).length === 0) return res.status(400).json({ error: "No matching quantities; existing BOQ was retained." });

    // 4. Calculate unit prices using AHSP and resource prices, then save BOQ rows
    const generatedBOQ = [];
    
    db.transaction(() => {
      db.run("DELETE FROM boq_items WHERE project_id = ?", [projectId]);
      for (const [code, quantity] of Object.entries(boqAccumulator)) {
        const cleanCode = code.replace(/^AHSP-/, '');
        let classification = classifications.find(c => c.code === cleanCode) || classifications.find(c => c.code === code);
        let ahsp = ahspAnalyses.find(a => a.code === code || a.code === cleanCode || a.classification_code === code || a.classification_code === cleanCode);

        if (!ahsp && classification) {
          ahsp = ahspAnalyses.find(a => a.code === classification.code || a.code === 'AHSP-' + classification.code || a.classification_code === classification.code);
        }

        if (ahsp && !classification) {
          classification = classifications.find(c => c.code === ahsp.classification_code || c.code === ahsp.code.replace(/^AHSP-/, ''));
        }

        if (!classification && !ahsp) continue;

        let unitPrice = 0.0;
        const ahspCodeToQuery = ahsp ? ahsp.code : (classification ? 'AHSP-' + classification.code : code);

        const details = db.query(`
          SELECT d.coefficient, d.waste_factor, p.price as price
          FROM ahsp_details d
          JOIN resources r ON d.resource_id = r.id
          LEFT JOIN resource_prices p ON r.id = p.resource_id AND p.region_id = ?
          WHERE d.ahsp_code = ? OR d.ahsp_code = ?
        `, [regionId, ahspCodeToQuery, code]);

        const complete = !!ahsp && details.length > 0 && details.every(det =>
          det.coefficient != null && Number.isFinite(det.coefficient) && det.coefficient >= 0 &&
          det.waste_factor != null && Number.isFinite(det.waste_factor) && det.waste_factor >= 0 &&
          det.price != null && Number.isFinite(det.price) && det.price >= 0);
        if (complete) {
          unitPrice = details.reduce((sum, det) => sum + det.coefficient * det.waste_factor * det.price, 0) *
            (1 + (ahsp.overhead_factor ?? 0.10));
        }
        const boqItemId = `${projectId}-${code}`;
        const description = ahsp ? ahsp.description : (classification ? classification.description : code);
        
        let rawUnit = (classification ? classification.unit : (ahsp ? 'm3' : 'pcs')).toLowerCase();
        if (rawUnit === 'm3' || rawUnit.includes('volume') || rawUnit.includes('cub')) rawUnit = 'm³';
        if (rawUnit === 'm2' || rawUnit.includes('area') || rawUnit.includes('sq')) rawUnit = 'm²';
        if (rawUnit === 'm' || rawUnit.includes('meter') || rawUnit.includes('length')) rawUnit = 'm';
        if (rawUnit === 'pcs' || rawUnit.includes('buah') || rawUnit.includes('count')) rawUnit = 'pcs';
        const unit = rawUnit;

        const quantityName = boqNameMap[code] || (unit === 'm³' ? 'Volume' : (unit === 'm²' ? 'Area' : (unit === 'm' ? 'Length' : 'Count')));

        const totalPrice = quantity * unitPrice;
        const sourceTitle = ahsp ? (ahsp.source_title || 'General') : (classification ? (classification.source_title || 'General') : 'General');

        db.run(`
          INSERT OR REPLACE INTO boq_items (id, project_id, classification_code, description, quantity, unit, unit_price, total_price, source_title, estimate_complete)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [boqItemId, projectId, code, description, quantity, unit, unitPrice, totalPrice, sourceTitle, complete ? 1 : 0]);

        generatedBOQ.push({
          id: boqItemId,
          classification_code: code,
          category: classification ? classification.category : (ahsp ? ahsp.category || 'Pekerjaan' : 'General'),
          description,
          quantity_name: quantityName,
          quantity,
          unit,
          estimate_complete: complete ? 1 : 0,
          unit_price: complete ? unitPrice : null,
          total_price: complete ? totalPrice : null,
          source_title: sourceTitle,
          elements: Array.from(boqElementMappings[code] || [])
        });
      }
    });

    res.json({ success: true, boq: generatedBOQ });

  } catch (e) {
    console.error('[Server] BOQ Generation error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET generated BOQ
app.get('/api/projects/:id/boq', (req, res) => {
  const projectId = req.params.id;
  try {
    const boqItems = db.query(`
      SELECT b.*, c.category
      FROM boq_items b
      JOIN classifications c ON b.classification_code = c.code
      WHERE b.project_id = ?
    `, [projectId]);

    const elements = db.query("SELECT * FROM ifc_elements WHERE project_id = ?", [projectId]);
    const rules = db.query("SELECT * FROM rules ORDER BY priority DESC");
    const overrides = db.query(`
      SELECT o.* FROM quantity_overrides o 
      JOIN ifc_elements e ON o.element_id = e.id 
      WHERE e.project_id = ?
    `, [projectId]);
    
    const overrideMap = {};
    for (const o of overrides) {
      if (!overrideMap[o.element_id]) overrideMap[o.element_id] = {};
      overrideMap[o.element_id][o.quantity_name] = o.override_value;
    }

    const classifications = db.query("SELECT * FROM classifications");
    const ahspAnalyses = db.query("SELECT * FROM ahsp_analyses");
    const classOverrides = db.query("SELECT * FROM classification_overrides WHERE project_id = ?", [projectId]);
    const classOverrideMap = {};
    for (const co of classOverrides) {
      classOverrideMap[co.element_id] = co.classification_code;
    }

    const result = boqItems.map(item => {
      const code = item.classification_code;
      const matchedGuids = [];
      let totalQty = 0;
      let detectedQName = null;
      let detectedUnit = null;
      
      for (const el of elements) {
        let props = {};
        try { props = JSON.parse(el.properties || '{}'); } catch(e) {}
        
        const context = {
          volume: el.volume,
          area: el.area,
          surface_area: el.surface_area,
          length: el.length,
          count: el.count,
          ...props
        };
        let activeQName = null;
        if (overrideMap[el.id]) {
          for (const [qName, oVal] of Object.entries(overrideMap[el.id])) {
            context[qName] = oVal;
            activeQName = qName;
            const qLower = qName.toLowerCase();
            if (qLower.includes('vol')) context.volume = oVal;
            if (qLower.includes('area') || qLower.includes('surf')) { context.area = oVal; context.surface_area = oVal; }
            if (qLower.includes('len') || qLower.includes('width') || qLower.includes('height')) context.length = oVal;
            if (qLower.includes('count') || qLower.includes('pcs') || qLower.includes('riser') || qLower.includes('no.')) context.count = oVal;
          }
        }
        
        const elTypeLower = (el.ifc_type_override || el.ifc_type).toLowerCase();
        const elMatLower = (el.material || '').toLowerCase();
        
        const overriddenCode = classOverrideMap[el.id] || classOverrideMap[el.global_id];
        if (overriddenCode) {
          if (overriddenCode === code || overriddenCode.replace(/^AHSP-/, '') === code.replace(/^AHSP-/, '')) {
            const cleanCode = overriddenCode.replace(/^AHSP-/, '');
            const classification = classifications.find(c => c.code === cleanCode) || classifications.find(c => c.code === overriddenCode);
            const unit = (classification ? classification.unit : 'pcs').toLowerCase();
            
            let qty = 0;
            if (unit.includes('m³') || unit.includes('volume') || unit.includes('cub') || unit.includes('m3')) {
              qty = context.volume;
              if (!activeQName) activeQName = 'Volume';
            } else if (unit.includes('m²') || unit.includes('area') || unit.includes('sq') || unit.includes('m2')) {
              qty = context.surface_area || context.area;
              if (!activeQName) activeQName = 'Area';
            } else if (unit.includes('kg') || unit.includes('ton')) {
              if (cleanCode === 'A.4.1.2') {
                qty = context.volume * 100.0;
                if (!activeQName) activeQName = 'Volume';
              } else {
                qty = context.count;
                if (!activeQName) activeQName = 'Count';
              }
            } else if (unit === 'm' || unit.includes('meter') || unit.includes('length')) {
              qty = context.length;
              if (!activeQName) activeQName = 'Length';
            } else {
              qty = context.count;
              if (!activeQName) activeQName = 'Count';
            }
            
            if (qty > 0) {
              matchedGuids.push(el.global_id);
              totalQty += qty;
              if (activeQName) detectedQName = activeQName;
              if (!detectedUnit && unit) detectedUnit = unit;
            }
          }
        } else {
          let highestRule = null;
          for (const rule of rules) {
            const ruleTypeLower = rule.ifc_type.toLowerCase();
            if (elTypeLower === ruleTypeLower || elTypeLower.startsWith(ruleTypeLower) || ruleTypeLower === 'all') {
              if (rule.material_filter && !elMatLower.includes(rule.material_filter.toLowerCase())) {
                continue;
              }
              const ruleTarget = rule.classification_code;
              const isMatch = ruleTarget === code || 
                (ahspAnalyses.some(a => a.code === ruleTarget && a.classification_code === code));
              if (isMatch) {
                if (!highestRule || rule.priority > highestRule.priority) {
                  highestRule = rule;
                }
              }
            }
          }

          if (highestRule) {
            const qty = evaluateExpression(highestRule.quantity_expression, context);
            if (qty > 0) {
              matchedGuids.push(el.global_id);
              totalQty += qty;
              if (activeQName) detectedQName = activeQName;
              else if (!detectedQName) detectedQName = highestRule.quantity_expression || 'Volume';
            }
          }
        }
      }

      let finalUnit = (detectedUnit || item.unit || 'pcs').toLowerCase();
      if (finalUnit === 'm3' || finalUnit.includes('volume') || finalUnit.includes('cub')) finalUnit = 'm³';
      else if (finalUnit === 'm2' || finalUnit.includes('area') || finalUnit.includes('sq')) finalUnit = 'm²';
      else if (finalUnit === 'm' || finalUnit.includes('meter') || finalUnit.includes('length')) finalUnit = 'm';
      else if (finalUnit === 'pcs' || finalUnit.includes('buah') || finalUnit.includes('count')) finalUnit = 'pcs';

      const finalQty = totalQty > 0 ? totalQty : item.quantity;
      const finalQName = detectedQName || (finalUnit === 'm³' ? 'Volume' : (finalUnit === 'm²' ? 'Area' : (finalUnit === 'm' ? 'Length' : 'Count')));
      const finalTotalPrice = finalQty * item.unit_price;

      return {
        ...item,
        unit_price: item.estimate_complete === 1 ? item.unit_price : null,
        quantity: finalQty,
        unit: finalUnit,
        quantity_name: finalQName,
        total_price: item.estimate_complete === 1 ? finalTotalPrice : null,
        elements: matchedGuids
      };
    });

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 7. Quantity overrides & audits
app.get('/api/projects/:id/overrides', (req, res) => {
  try {
    const overrides = db.query(`
      SELECT o.*, e.name as element_name, e.ifc_type, e.global_id
      FROM quantity_overrides o
      JOIN ifc_elements e ON o.element_id = e.id
      WHERE e.project_id = ?
    `, [req.params.id]);
    res.json(overrides);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/projects/:id/overrides', (req, res) => {
  try {
    const { element_id, quantity_name, override_value, reason, updated_by } = req.body;
    
    const el = db.get("SELECT * FROM ifc_elements WHERE id = ?", [element_id]);
    if (!el) return res.status(404).json({ error: 'Element not found' });
    
    const calculated_value = el[quantity_name] || 0.0;
    const overrideId = element_id + '-' + quantity_name;
    
    db.run(`
      INSERT INTO quantity_overrides (id, element_id, quantity_name, calculated_value, override_value, reason, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        override_value=excluded.override_value,
        reason=excluded.reason,
        updated_by=excluded.updated_by,
        updated_at=datetime('now')
    `, [overrideId, element_id, quantity_name, calculated_value, override_value, reason || '', updated_by || 'User']);
    
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/projects/:id/overrides/:overrideId', (req, res) => {
  try {
    db.run("DELETE FROM quantity_overrides WHERE id = ?", [req.params.overrideId]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Get Local Ollama Models ---
app.get('/api/ollama/models', async (req, res) => {
  try {
    const { default: ollama } = await import('ollama');
    const response = await ollama.list();
    res.json({ models: response.models || [] });
  } catch (err) {
    console.error('[Server] Failed to fetch Ollama models:', err);
    res.status(500).json({ error: 'Failed to fetch local Ollama models. Is Ollama running?' });
  }
});

// Export Rules
app.get('/api/rules/export', (req, res) => {
  try {
    const rules = db.query("SELECT * FROM rules");
    if (req.query.format === 'csv') {
      let csv = "ID,Rule Name,IFC Type,Material Filter,Classification Code,Quantity Expression,Priority\n";
      rules.forEach(r => {
        csv += [
          escapeCsv(r.id),
          escapeCsv(r.rule_name),
          escapeCsv(r.ifc_type),
          escapeCsv(r.material_filter),
          escapeCsv(r.classification_code),
          escapeCsv(r.quantity_expression),
          r.priority ?? 10
        ].join(",") + "\n";
      });
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="rules_backup.csv"');
      return res.send(csv);
    }
    res.json(rules);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Import Rules
app.post('/api/rules/import', (req, res) => {
  const { rules, csvText } = req.body;
  if (csvText) {
    try {
      const lines = csvText.split(/\r?\n/);
      if (lines.length < 2) {
        return res.status(400).json({ error: 'Empty or invalid CSV file' });
      }
      const headerRow = parseCsvLine(lines[0]);
      const isHtmlTableFormat = headerRow.includes('IFC Class') || headerRow.length === 6;

      const importedRules = [];
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        const row = parseCsvLine(lines[i]);
        
        if (isHtmlTableFormat) {
          if (row.length < 5) continue;
          const ruleName = row[0] || '';
          const ifcType = row[1] || '';
          let materialFilter = row[2] || '';
          if (materialFilter.toLowerCase() === 'any' || !materialFilter) {
            materialFilter = null;
          }
          let classCode = row[3] || '';
          const parenMatch = classCode.match(/\(([^)]+)\)/);
          if (parenMatch) {
            classCode = parenMatch[1];
          }
          const formula = row[4] || '';
          const priority = row[5] ? parseInt(row[5], 10) : 10;
          
          importedRules.push({
            id: `rule-${Date.now()}-${i}`,
            rule_name: ruleName,
            ifc_type: ifcType,
            material_filter: materialFilter,
            classification_code: classCode,
            quantity_expression: formula,
            priority: priority
          });
        } else {
          if (row.length < 5) continue;
          importedRules.push({
            id: row[0] || `rule-${Date.now()}-${i}`,
            rule_name: row[1] || '',
            ifc_type: row[2] || '',
            material_filter: row[3] || null,
            classification_code: row[4] || '',
            quantity_expression: row[5] || '',
            priority: row[6] ? parseInt(row[6], 10) : 10
          });
        }
      }
      db.transaction(() => {
        for (const rule of importedRules) {
          db.run("INSERT OR IGNORE INTO classifications (code, description, unit, category) VALUES (?, ?, 'pcs', 'Imported')",
            [rule.classification_code, rule.rule_name]);
          db.run(`
            INSERT OR REPLACE INTO rules (id, rule_name, ifc_type, material_filter, classification_code, quantity_expression, priority)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `, [
            rule.id,
            rule.rule_name,
            rule.ifc_type,
            rule.material_filter,
            rule.classification_code,
            rule.quantity_expression,
            rule.priority
          ]);
        }
      });
      return res.json({ success: true, count: importedRules.length });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (!rules || !Array.isArray(rules)) {
    return res.status(400).json({ error: 'Rules array or csvText required' });
  }
  try {
    db.transaction(() => {
      for (const rule of rules) {
        db.run("INSERT OR IGNORE INTO classifications (code, description, unit, category) VALUES (?, ?, 'pcs', 'Imported')",
          [rule.classification_code, rule.rule_name]);
        db.run(`
          INSERT OR REPLACE INTO rules (id, rule_name, ifc_type, material_filter, classification_code, quantity_expression, priority)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
          rule.id,
          rule.rule_name,
          rule.ifc_type,
          rule.material_filter || null,
          rule.classification_code,
          rule.quantity_expression,
          rule.priority || 10
        ]);
      }
    });
    res.json({ success: true, count: rules.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Update AHSP breakdown detail coefficient and waste factor
app.post('/api/ahsp-details/update', (req, res) => {
  const { id, coefficient, waste_factor } = req.body;
  if (!id || coefficient === undefined || waste_factor === undefined) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }
  try {
    db.run("UPDATE ahsp_details SET coefficient = ?, waste_factor = ? WHERE id = ?", [coefficient, waste_factor, id]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Add new resource breakdown detail item
app.post('/api/ahsp-details/add', (req, res) => {
  const { ahsp_code, resource_id, coefficient, waste_factor } = req.body;
  if (!ahsp_code || !resource_id || coefficient === undefined) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }
  try {
    const detailId = `${ahsp_code}-${resource_id}`;
    db.run(`
      INSERT OR REPLACE INTO ahsp_details (id, ahsp_code, resource_id, coefficient, waste_factor)
      VALUES (?, ?, ?, ?, ?)
    `, [detailId, ahsp_code, resource_id, coefficient, waste_factor ?? 1.0]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Delete breakdown detail item
app.post('/api/ahsp-details/:id/delete', (req, res) => {
  try {
    db.run("DELETE FROM ahsp_details WHERE id = ?", [req.params.id]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Export AHSP Library as CSV or JSON
app.get('/api/ahsp/export', (req, res) => {
  try {
    if (req.query.format === 'json') {
      const classifications = db.query("SELECT * FROM classifications");
      const resources = db.query("SELECT * FROM resources");
      const resource_prices = db.query("SELECT * FROM resource_prices");
      const ahsp_analyses = db.query("SELECT * FROM ahsp_analyses");
      const ahsp_details = db.query("SELECT * FROM ahsp_details");
      return res.json({
        classifications,
        resources,
        resource_prices,
        ahsp_analyses,
        ahsp_details
      });
    }

    const query = `
      SELECT 
        a.code AS analysis_code,
        a.classification_code AS wbs_item,
        a.source_title AS source_catalog,
        a.description AS analysis_description,
        a.overhead_factor,
        d.resource_id,
        r.category AS resource_category,
        r.description AS resource_description,
        r.unit AS resource_unit,
        d.coefficient,
        COALESCE(p.price, 0) AS resource_price
      FROM ahsp_analyses a
      LEFT JOIN ahsp_details d ON a.code = d.ahsp_code
      LEFT JOIN resources r ON d.resource_id = r.id
      LEFT JOIN resource_prices p ON r.id = p.resource_id AND p.region_id = 'R-JKT'
    `;
    const rows = db.query(query);
    
    let csv = "Analysis Code,WBS Item,Source Catalog,Analysis Description,Overhead Factor,Resource ID,Resource Category,Resource Description,Resource Unit,Coefficient,Resource Price\n";
    
    rows.forEach(r => {
      csv += [
        escapeCsv(r.analysis_code),
        escapeCsv(r.wbs_item),
        escapeCsv(r.source_catalog),
        escapeCsv(r.analysis_description),
        r.overhead_factor ?? 0.10,
        escapeCsv(r.resource_id),
        escapeCsv(r.resource_category),
        escapeCsv(r.resource_description),
        escapeCsv(r.resource_unit),
        r.coefficient !== null && r.coefficient !== undefined ? r.coefficient : "",
        r.resource_price !== null && r.resource_price !== undefined ? r.resource_price : ""
      ].join(",") + "\n";
    });
    
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="ahsp_export.csv"');
    res.send(csv);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Import AHSP Library from CSV or JSON
app.post('/api/ahsp/import', (req, res) => {
  const { csvText, jsonData } = req.body;
  if (!csvText && !jsonData) {
    return res.status(400).json({ error: 'csvText or jsonData is required' });
  }
  
  try {
    // Log backup in Price Unit Analysis folder
    try {
      const dirPath = path.join(__dirname, 'Price Unit Analysis');
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
      const ext = jsonData ? 'json' : 'csv';
      const filepath = path.join(dirPath, `imported_${Date.now()}.${ext}`);
      fs.writeFileSync(filepath, jsonData ? JSON.stringify(jsonData, null, 2) : csvText, 'utf8');
    } catch (err) {
      console.error('[Server] Failed to write import log file:', err);
    }

    if (jsonData) {
      db.transaction(() => {
        importUnifiedLibraryData(jsonData, jsonData.sourceTitle || 'Imported JSON');
      });
      return res.json({ success: true, message: 'Successfully imported JSON library data.' });
    }

    const lines = csvText.split(/\r?\n/);
    if (lines.length < 2) {
      return res.status(400).json({ error: 'Empty or invalid CSV file' });
    }
    
    const headerRow = parseCsvLine(lines[0]);
    const isHtmlTableFormat = headerRow.length === 4 || !headerRow.includes('Resource ID');
    
    db.transaction(() => {
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        const row = parseCsvLine(lines[i]);
        
        if (isHtmlTableFormat) {
          if (row.length < 3) continue;
          const analysis_code = row[0];
          const wbs_item = row[1] || analysis_code;
          const source_catalog = row[2] || 'Imported';
          const analysis_description = row[3] || '';
          
          db.run(`
            INSERT OR REPLACE INTO classifications (code, description, unit, category, source_title)
            VALUES (?, ?, 'pcs', 'Imported', ?)
          `, [wbs_item, analysis_description, source_catalog]);
          
          db.run(`
            INSERT OR REPLACE INTO ahsp_analyses (code, classification_code, description, overhead_factor, source_title)
            VALUES (?, ?, ?, 0.10, ?)
          `, [analysis_code, wbs_item, analysis_description, source_catalog]);
        } else {
          if (row.length < 4) continue;
          
          const analysis_code = row[0];
          const wbs_item = row[1] || analysis_code;
          const source_catalog = row[2] || 'Imported';
          const analysis_description = row[3] || '';
          const overhead_factor = row[4] ? parseFloat(row[4]) : 0.10;
          
          const resource_id = row[5];
          const resource_category = row[6];
          const resource_description = row[7];
          const resource_unit = row[8];
          const coefficient = row[9] ? parseFloat(row[9]) : null;
          const resource_price = row[10] ? parseFloat(row[10]) : null;
          
          db.run(`
            INSERT OR REPLACE INTO classifications (code, description, unit, category, source_title)
            VALUES (?, ?, ?, ?, ?)
          `, [wbs_item, analysis_description, resource_unit || 'pcs', 'Imported', source_catalog]);
          
          db.run(`
            INSERT OR REPLACE INTO ahsp_analyses (code, classification_code, description, overhead_factor, source_title)
            VALUES (?, ?, ?, ?, ?)
          `, [analysis_code, wbs_item, analysis_description, isNaN(overhead_factor) ? 0.10 : overhead_factor, source_catalog]);
          
          if (resource_id) {
            db.run(`
              INSERT OR REPLACE INTO resources (id, category, description, unit)
              VALUES (?, ?, ?, ?)
            `, [resource_id, resource_category || 'Material', resource_description || '', resource_unit || '']);
            
            if (resource_price !== null && !isNaN(resource_price)) {
              const regions = ['R-JKT', 'R-BDG', 'R-SBY', 'R-PAP'];
              regions.forEach(reg => {
                const priceId = `${reg}-${resource_id}`;
                db.run(`
                  INSERT OR REPLACE INTO resource_prices (id, resource_id, region_id, price, effective_date)
                  VALUES (?, ?, ?, ?, date('now'))
                `, [priceId, resource_id, reg, resource_price]);
              });
            }
            
            if (coefficient !== null && !isNaN(coefficient)) {
              const detailId = `${analysis_code}-${resource_id}`;
              db.run(`
                INSERT OR REPLACE INTO ahsp_details (id, ahsp_code, resource_id, coefficient, waste_factor)
                VALUES (?, ?, ?, ?, 1.0)
              `, [detailId, analysis_code, resource_id, coefficient]);
            }
          }
        }
      }
    });

    res.json({ success: true, message: `Successfully imported CSV rows.` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Reset & Reload Local AHSP Catalogs from local directory
app.post('/api/ahsp/reset', (req, res) => {
  try {
    db.transaction(() => {
      // 1. Clear database tables
      db.run("DELETE FROM classifications");
      db.run("DELETE FROM resources");
      db.run("DELETE FROM resource_prices");
      db.run("DELETE FROM ahsp_analyses");
      db.run("DELETE FROM ahsp_details");
      db.run("DELETE FROM rules");
      db.run("DELETE FROM classification_overrides");
      db.run("DELETE FROM quantity_overrides");
      db.run("DELETE FROM boq_items");
      db.run("DELETE FROM catalog_metadata");
      db.run("DELETE FROM validation_reports");
      
      console.log("[Reset] Database tables cleared.");

      // Helper: load a rules JSON file (array of rule objects) into the rules table
      const loadRulesFile = (rulesPath, defaultCategory) => {
        if (!fs.existsSync(rulesPath)) return 0;
        const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
        let count = 0;
        for (const rule of rules) {
          db.run("INSERT OR IGNORE INTO classifications (code, description, unit, category) VALUES (?, ?, 'pcs', ?)",
            [rule.classification_code, rule.rule_name, defaultCategory]);
          db.run(`INSERT OR REPLACE INTO rules
            (id, rule_name, ifc_type, material_filter, classification_code, quantity_expression, priority)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [rule.id, rule.rule_name, rule.ifc_type, rule.material_filter || null,
             rule.classification_code, rule.quantity_expression, rule.priority || 10]);
          count++;
        }
        return count;
      };

      // Helper: read title from a metadata file (any path)
      const readTitle = (metaPath, fallback) => {
        if (!fs.existsSync(metaPath)) return fallback;
        try { return JSON.parse(fs.readFileSync(metaPath, 'utf8')).title || fallback; } catch { return fallback; }
      };

      // Helper: find a file in a directory matching a pattern (case-insensitive)
      const findByPattern = (dir, pattern) => {
        if (!fs.existsSync(dir)) return null;
        const f = fs.readdirSync(dir).find(n => n.toLowerCase().includes(pattern.toLowerCase()));
        return f ? path.join(dir, f) : null;
      };

      // 2. Parse and load from local folder E:\Documents\Practice\xeokit\AHSP
      const ahspDir = "E:\\Documents\\Practice\\xeokit\\AHSP";
      if (!fs.existsSync(ahspDir)) {
        throw new Error(`AHSP directory not found: ${ahspDir}`);
      }

      const subdirs = fs.readdirSync(ahspDir).filter(name => {
        const fullPath = path.join(ahspDir, name);
        return fs.statSync(fullPath).isDirectory();
      });

      for (const subdirName of subdirs) {
        if (subdirName !== "AHSP SNI") {
          continue;
        }
        const subDir = path.join(ahspDir, subdirName);
        
        // Find metadata title
        const metaPath = findByPattern(subDir, "metadata");
        let fallbackTitle = subdirName.replace("AHSP ", "Analisis Harga Satuan Pekerjaan ");
        if (subdirName === "AHSP") {
          fallbackTitle = "Normalized AHSP Bidang Cipta Karya Library";
        }
        const title = readTitle(metaPath, fallbackTitle);

        // Find main library file. Prefer files containing "ahsp_library"
        let libPath = findByPattern(subDir, "ahsp_library");
        if (!libPath) {
          // Fallback: look for json file containing "ahsp" but not metadata/resources/labor/etc.
          libPath = fs.readdirSync(subDir).find(n => {
            const nl = n.toLowerCase();
            return nl.includes("ahsp") && 
                   !nl.includes("metadata") && 
                   !nl.includes("resources") && 
                   !nl.includes("labor") && 
                   !nl.includes("equipment") && 
                   !nl.includes("materials") && 
                   !nl.includes("rules") && 
                   !nl.includes("validation");
          });
          if (libPath) {
            libPath = path.join(subDir, libPath);
          }
        }

        if (libPath && fs.existsSync(libPath)) {
          importUnifiedLibraryData(JSON.parse(fs.readFileSync(libPath, 'utf8')), title);
          console.log(`[Reset] Loaded library for catalog: ${title} (${path.basename(libPath)})`);
        }

        // Load standalone resources if present
        const resPath = findByPattern(subDir, "resources");
        if (resPath && fs.existsSync(resPath)) {
          const rawResources = JSON.parse(fs.readFileSync(resPath, 'utf8'));
          const regions = ['R-JKT', 'R-BDG', 'R-SBY', 'R-PAP'];
          const rateMapping = {
            'Labor':     { 'R-JKT': 120000, 'R-BDG': 108000, 'R-SBY': 114000, 'R-PAP': 216000 },
            'Material':  { 'R-JKT':  50000, 'R-BDG':  45000, 'R-SBY':  48000, 'R-PAP':  90000 },
            'Equipment': { 'R-JKT': 150000, 'R-BDG': 135000, 'R-SBY': 142000, 'R-PAP': 270000 }
          };
          for (const r of rawResources) {
            db.run("INSERT OR IGNORE INTO resources (id, category, description, unit) VALUES (?, ?, ?, ?)",
              [r.id, r.category || 'Material', r.name || r.description || '', r.unit || '']);
            const cat = r.category || 'Material';
            regions.forEach(reg => {
              const price = rateMapping[cat]?.[reg] ?? 50000;
              db.run("INSERT OR IGNORE INTO resource_prices (id, resource_id, region_id, price, effective_date) VALUES (?, ?, ?, ?, ?)",
                [`${reg}-${r.id}`, r.id, reg, price, '2026-07-26']);
            });
          }
          console.log(`[Reset] Loaded standalone resources for catalog: ${title} (${path.basename(resPath)})`);
        }

        // Load rules if present
        const rulesPath = findByPattern(subDir, "rules");
        if (rulesPath && fs.existsSync(rulesPath)) {
          const catName = subdirName.replace("AHSP ", "");
          const n = loadRulesFile(rulesPath, catName);
          console.log(`[Reset] Loaded ${n} rules for catalog: ${title} (${path.basename(rulesPath)})`);
        }
      }
    });

    res.json({ success: true, message: "Database reset and local catalog directories parsed successfully." });
  } catch (e) {
    console.error("[Reset] Error occurred during reset-reload operation:", e);
    res.status(500).json({ error: e.message });
  }
});

// Clear all AHSP/catalog data without reloading defaults
app.post('/api/ahsp/clear', (req, res) => {
  try {
    db.transaction(() => {
      db.run("DELETE FROM ahsp_details");
      db.run("DELETE FROM ahsp_analyses");
      db.run("DELETE FROM classifications");
      db.run("DELETE FROM resources");
      db.run("DELETE FROM resource_prices");
      db.run("DELETE FROM catalog_metadata");
      db.run("DELETE FROM validation_reports");
      db.run("DELETE FROM boq_items");
    });
    console.log("[Clear] Price Unit Analysis database cleared.");
    res.json({ success: true, message: "Price Unit Analysis database cleared." });
  } catch (e) {
    console.error("[Clear] Error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Clear all mapping rules without touching catalog data
app.post('/api/rules/clear', (req, res) => {
  try {
    db.transaction(() => {
      db.run("DELETE FROM rules");
      db.run("DELETE FROM classification_overrides");
      db.run("DELETE FROM quantity_overrides");
      db.run("DELETE FROM boq_items");
    });
    console.log("[Clear] Mapping & Rules database cleared.");
    res.json({ success: true, message: "Mapping & Rules database cleared." });
  } catch (e) {
    console.error("[Clear] Error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Import manual QTO overrides and classification resumes matching by global_id
app.post('/api/projects/:projectId/qto/import', (req, res) => {
  const { projectId } = req.params;
  const { qto } = req.body;
  if (!qto || !Array.isArray(qto)) {
    return res.status(400).json({ error: 'QTO array required' });
  }
  try {
    db.transaction(() => {
      const elements = db.query("SELECT id, global_id FROM ifc_elements WHERE project_id = ?", [projectId]);
      const guidToIdMap = {};
      elements.forEach(el => {
        guidToIdMap[el.global_id] = el.id;
      });

      for (const item of qto) {
        const elId = guidToIdMap[item.global_id];
        if (!elId) continue;

        if (item.overrides && typeof item.overrides === 'object') {
          for (const [qtyName, oVal] of Object.entries(item.overrides)) {
            const overrideId = elId + '-' + qtyName;
            db.run(`
              INSERT OR REPLACE INTO quantity_overrides (id, element_id, quantity_name, calculated_value, override_value, reason, updated_by)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `, [overrideId, elId, qtyName, 0.0, oVal, 'Imported override resume', 'JSON Import']);
          }
        }

        if (item.manual_classification) {
          db.run(`
            INSERT OR REPLACE INTO classification_overrides (project_id, element_id, classification_code)
            VALUES (?, ?, ?)
          `, [projectId, elId, item.manual_classification]);
        }
      }
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Helper for resetting
function importUnifiedLibraryData(data, sourceTitle = 'General') {
  if (Array.isArray(data)) {
    for (const item of data) {
      if (!item.code) continue;
      const targetSource = item.source_title || sourceTitle;
      db.run("INSERT OR REPLACE INTO classifications (code, description, unit, category, source_title) VALUES (?, ?, ?, ?, ?)",
        [item.code, item.description || '', item.unit || 'pcs', item.category || 'General', targetSource]);
      const analysisCode = item.code.startsWith('AHSP-') ? item.code : `AHSP-${item.code}`;
      db.run("INSERT OR REPLACE INTO ahsp_analyses (code, classification_code, description, overhead_factor, source_title) VALUES (?, ?, ?, 0.10, ?)",
        [analysisCode, item.code, item.description || '', targetSource]);
      if (item.details && Array.isArray(item.details)) {
        for (const d of item.details) {
          const resId = d.resource_id || d.resource;
          if (!resId) continue;
          db.run("INSERT OR IGNORE INTO resources (id, category, description, unit) VALUES (?, 'Material', ?, '')",
            [resId, `Placeholder resource ${resId}`]);
          const detailId = `${analysisCode}-${resId}`;
          db.run("INSERT OR REPLACE INTO ahsp_details (id, ahsp_code, resource_id, coefficient, waste_factor) VALUES (?, ?, ?, ?, ?)",
            [detailId, analysisCode, resId, d.coefficient || 0, d.waste_factor || 1.0]);
        }
      }
    }
    return;
  }
  if (data.classifications && Array.isArray(data.classifications)) {
    for (const c of data.classifications) {
      db.run("INSERT OR REPLACE INTO classifications (code, description, unit, category, source_title) VALUES (?, ?, ?, ?, ?)",
        [c.code, c.description, c.unit, c.category, c.source_title || sourceTitle]);
    }
  }
  if (data.resources && Array.isArray(data.resources)) {
    for (const r of data.resources) {
      db.run("INSERT OR REPLACE INTO resources (id, category, description, unit) VALUES (?, ?, ?, ?)",
        [r.id, r.category, r.description || r.name || '', r.unit || '']);
    }
  }
  if (data.resource_prices && Array.isArray(data.resource_prices)) {
    for (const rp of data.resource_prices) {
      // Safety guard: insert placeholder resource if missing
      db.run("INSERT OR IGNORE INTO resources (id, category, description, unit) VALUES (?, 'Material', ?, '')",
        [rp.resource_id, `Placeholder resource ${rp.resource_id}`]);
      db.run("INSERT OR REPLACE INTO resource_prices (id, resource_id, region_id, price, effective_date) VALUES (?, ?, ?, ?, ?)",
        [rp.id, rp.resource_id, rp.region_id, rp.price, rp.effective_date]);
    }
  }
  if (data.ahsp_analyses && Array.isArray(data.ahsp_analyses)) {
    for (const a of data.ahsp_analyses) {
      const targetSource = a.source_title || sourceTitle;
      // Safety guard: insert placeholder classification if missing
      db.run("INSERT OR IGNORE INTO classifications (code, description, unit, category, source_title) VALUES (?, ?, 'pcs', 'General', ?)",
        [a.classification_code, `Placeholder classification ${a.classification_code}`, targetSource]);
      db.run("INSERT OR REPLACE INTO ahsp_analyses (code, classification_code, description, overhead_factor, source_title) VALUES (?, ?, ?, ?, ?)",
        [a.code, a.classification_code, a.description, a.overhead_factor, targetSource]);
    }
  }
  if (data.ahsp_details && Array.isArray(data.ahsp_details)) {
    for (const d of data.ahsp_details) {
      const targetSource = d.source_title || sourceTitle;
      // Safety guards: insert placeholders
      db.run("INSERT OR IGNORE INTO resources (id, category, description, unit) VALUES (?, 'Material', ?, '')",
        [d.resource_id, `Placeholder resource ${d.resource_id}`]);
      db.run("INSERT OR IGNORE INTO ahsp_analyses (code, classification_code, description, overhead_factor, source_title) VALUES (?, ?, 'Placeholder Analysis', 0.10, ?)",
        [d.ahsp_code, d.ahsp_code, targetSource]);
      db.run("INSERT OR REPLACE INTO ahsp_details (id, ahsp_code, resource_id, coefficient, waste_factor) VALUES (?, ?, ?, ?, ?)",
        [d.id, d.ahsp_code, d.resource_id, d.coefficient, d.waste_factor]);
    }
  }
  // Synthesize analyses for classifications that have none (e.g. BM which has classifications but no ahsp_type data)
  if (data.classifications && Array.isArray(data.classifications) &&
      (!data.ahsp_analyses || data.ahsp_analyses.length === 0)) {
    for (const c of data.classifications) {
      db.run("INSERT OR IGNORE INTO ahsp_analyses (code, classification_code, description, overhead_factor, source_title) VALUES (?, ?, ?, 0.10, ?)",
        [c.code, c.code, c.description, sourceTitle]);
    }
  }
}

// Get classification overrides for a project
app.get('/api/projects/:projectId/classification-overrides', (req, res) => {
  try {
    const rows = db.query("SELECT * FROM classification_overrides WHERE project_id = ?", [req.params.projectId]);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Set manual classification override
app.post('/api/projects/:projectId/elements/:elementId/classification', (req, res) => {
  const { projectId, elementId } = req.params;
  const { classificationCode } = req.body;
  
  if (!classificationCode) {
    try {
      db.run("DELETE FROM classification_overrides WHERE project_id = ? AND element_id = ?", [projectId, elementId]);
      return res.json({ success: true });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  try {
    db.run(`
      INSERT OR REPLACE INTO classification_overrides (project_id, element_id, classification_code)
      VALUES (?, ?, ?)
    `, [projectId, elementId, classificationCode]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Clear manual classification override
app.delete('/api/projects/:projectId/elements/:elementId/classification', (req, res) => {
  const { projectId, elementId } = req.params;
  try {
    db.run("DELETE FROM classification_overrides WHERE project_id = ? AND element_id = ?", [projectId, elementId]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Set manual IFC type override/correction
app.post('/api/projects/:projectId/elements/:elementId/ifc-type-override', (req, res) => {
  const { projectId, elementId } = req.params;
  const { ifcTypeOverride } = req.body;
  try {
    db.run("UPDATE ifc_elements SET ifc_type_override = ? WHERE id = ? AND project_id = ?",
      [ifcTypeOverride || null, elementId, projectId]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Equipment Templates ---
app.get('/api/equipment/export', (req, res) => {
  try {
    const rows = db.query("SELECT * FROM resources WHERE category = 'Equipment'");
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/equipment/import', (req, res) => {
  const items = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected array' });
  try {
    db.transaction(() => {
      for (const item of items) {
        db.run("INSERT OR REPLACE INTO resources (id, category, description, unit) VALUES (?, 'Equipment', ?, ?)",
          [item.id, item.description || item.name || '', item.unit || '']);
      }
    });
    res.json({ success: true, count: items.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Labor Templates ---
app.get('/api/labor/export', (req, res) => {
  try {
    const rows = db.query("SELECT * FROM resources WHERE category = 'Labor'");
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/labor/import', (req, res) => {
  const items = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected array' });
  try {
    db.transaction(() => {
      for (const item of items) {
        db.run("INSERT OR REPLACE INTO resources (id, category, description, unit) VALUES (?, 'Labor', ?, ?)",
          [item.id, item.description || item.name || '', item.unit || '']);
      }
    });
    res.json({ success: true, count: items.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Materials Templates ---
app.get('/api/materials/export', (req, res) => {
  try {
    const rows = db.query("SELECT * FROM resources WHERE category = 'Material'");
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/materials/import', (req, res) => {
  const items = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected array' });
  try {
    db.transaction(() => {
      for (const item of items) {
        db.run("INSERT OR REPLACE INTO resources (id, category, description, unit) VALUES (?, 'Material', ?, ?)",
          [item.id, item.description || item.name || '', item.unit || '']);
      }
    });
    res.json({ success: true, count: items.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Resources Templates ---
app.get('/api/resources/export', (req, res) => {
  try {
    const rows = db.query("SELECT * FROM resources");
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/resources/import', (req, res) => {
  const items = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected array' });
  try {
    db.transaction(() => {
      for (const item of items) {
        db.run("INSERT OR REPLACE INTO resources (id, category, description, unit) VALUES (?, ?, ?, ?)",
          [item.id, item.category || 'Material', item.description || item.name || '', item.unit || '']);
      }
    });
    res.json({ success: true, count: items.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Price Templates ---
app.get('/api/prices/export', (req, res) => {
  try {
    const rows = db.query("SELECT * FROM resource_prices");
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/prices/import', (req, res) => {
  const items = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected array' });
  try {
    db.transaction(() => {
      for (const item of items) {
        // Ensure resource placeholder exists
        db.run("INSERT OR IGNORE INTO resources (id, category, description, unit) VALUES (?, 'Material', ?, '')",
          [item.resource_id, `Placeholder resource ${item.resource_id}`]);
        db.run("INSERT OR REPLACE INTO resource_prices (id, resource_id, region_id, price, effective_date) VALUES (?, ?, ?, ?, ?)",
          [item.id, item.resource_id, item.region_id, item.price, item.effective_date || '2026-07-25']);
      }
    });
    res.json({ success: true, count: items.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- AHSP Formulas (analyses & details) ---
app.get('/api/analyses/export', (req, res) => {
  try {
    const ahsp_analyses = db.query("SELECT * FROM ahsp_analyses");
    const ahsp_details = db.query("SELECT * FROM ahsp_details");
    res.json({ ahsp_analyses, ahsp_details });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/analyses/import', (req, res) => {
  const data = req.body;
  try {
    db.transaction(() => {
      if (data.ahsp_analyses && Array.isArray(data.ahsp_analyses)) {
        for (const a of data.ahsp_analyses) {
          // Ensure classification exists
          db.run("INSERT OR IGNORE INTO classifications (code, description, unit, category) VALUES (?, ?, 'pcs', 'General')",
            [a.classification_code, a.description || `Classification ${a.classification_code}`]);
          db.run("INSERT OR REPLACE INTO ahsp_analyses (code, classification_code, description, overhead_factor) VALUES (?, ?, ?, ?)",
            [a.code, a.classification_code, a.description, a.overhead_factor || 0.10]);
        }
      }
      if (data.ahsp_details && Array.isArray(data.ahsp_details)) {
        for (const d of data.ahsp_details) {
          db.run("INSERT OR IGNORE INTO resources (id, category, description, unit) VALUES (?, 'Material', ?, '')",
            [d.resource_id, `Placeholder resource ${d.resource_id}`]);
          db.run("INSERT OR IGNORE INTO ahsp_analyses (code, classification_code, description, overhead_factor) VALUES (?, ?, 'Placeholder Analysis', 0.10)",
            [d.ahsp_code, d.ahsp_code]);
          db.run("INSERT OR REPLACE INTO ahsp_details (id, ahsp_code, resource_id, coefficient, waste_factor) VALUES (?, ?, ?, ?, ?)",
            [d.id, d.ahsp_code, d.resource_id, d.coefficient, d.waste_factor || 1.0]);
        }
      }
    });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Metadata Templates ---
app.get('/api/metadata/export', (req, res) => {
  try {
    const rows = db.query("SELECT * FROM catalog_metadata");
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/metadata/import', (req, res) => {
  const items = req.body;
  const itemsArray = Array.isArray(items) ? items : [items];
  try {
    db.transaction(() => {
      for (const item of itemsArray) {
        db.run("INSERT OR REPLACE INTO catalog_metadata (id, name, version, region, author) VALUES (?, ?, ?, ?, ?)",
          [item.id || `meta-${Date.now()}`, item.name || 'Unnamed Catalog', item.version || '1.0', item.region || '', item.author || '']);
      }
    });
    res.json({ success: true, count: itemsArray.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Validation Report ---
app.get('/api/validation/export', (req, res) => {
  try {
    // Generate audit details
    const orphanDetails = db.query(`
      SELECT d.* FROM ahsp_details d 
      LEFT JOIN resources r ON d.resource_id = r.id 
      WHERE r.id IS NULL
    `);
    const orphanAnalyses = db.query(`
      SELECT d.* FROM ahsp_details d
      LEFT JOIN ahsp_analyses a ON d.ahsp_code = a.code
      WHERE a.code IS NULL
    `);
    const missingPrices = db.query(`
      SELECT r.id, r.description FROM resources r
      LEFT JOIN resource_prices p ON r.id = p.resource_id
      WHERE p.price IS NULL OR p.price = 0
    `);

    const audit = {
      orphan_details_count: orphanDetails.length,
      orphan_analyses_count: orphanAnalyses.length,
      missing_prices_count: missingPrices.length,
      timestamp: new Date().toISOString()
    };

    // Save report to DB
    const reportId = `report-${Date.now()}`;
    const reportName = `Validation Audit Log - ${new Date().toLocaleDateString()}`;
    const issuesCount = orphanDetails.length + orphanAnalyses.length + missingPrices.length;
    const details = JSON.stringify({ orphanDetails, orphanAnalyses, missingPrices }, null, 2);

    db.run("INSERT OR REPLACE INTO validation_reports (id, name, issues_count, details) VALUES (?, ?, ?, ?)",
      [reportId, reportName, issuesCount, details]);

    const reports = db.query("SELECT * FROM validation_reports");
    res.json({ reports, audit });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/validation/import', (req, res) => {
  const data = req.body;
  const reportsArray = Array.isArray(data) ? data : (data.reports ? data.reports : [data]);
  try {
    db.transaction(() => {
      for (const r of reportsArray) {
        db.run("INSERT OR REPLACE INTO validation_reports (id, name, issues_count, details) VALUES (?, ?, ?, ?)",
          [r.id || `report-${Date.now()}`, r.name || 'Imported Validation Report', r.issues_count || 0, typeof r.details === 'string' ? r.details : JSON.stringify(r.details || {})]);
      }
    });
    res.json({ success: true, count: reportsArray.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- FastMCP Bridge Endpoints ---
const pendingMcpCalls = [];
const mcpCallResults = new Map();

app.post('/api/mcp/call', async (req, res) => {
  const { tool, args = {} } = req.body;
  if (!tool) {
    return res.status(400).json({ success: false, error: "Missing tool name." });
  }

  // Handle server-side direct tools immediately if possible
  try {
    if (tool === 'get_schedule_tasks_backend') {
      const rows = db.query("SELECT * FROM schedules_4d ORDER BY created_at ASC");
      return res.json({ success: true, tasks: rows });
    }
    if (tool === 'search_ahsp_catalog_backend') {
      const q = args.query ? `%${args.query}%` : '%';
      const rows = db.query("SELECT * FROM ahsp_master WHERE kode_ahsp LIKE ? OR deskripsi LIKE ? LIMIT 50", [q, q]);
      return res.json({ success: true, items: rows });
    }
    if (tool === 'get_boq_items_backend') {
      const rows = db.query("SELECT * FROM boq_5d");
      return res.json({ success: true, items: rows });
    }
  } catch (err) {
    console.error("[MCP] Direct handler error:", err);
  }

  // Queue for connected frontend viewer
  const callId = `call_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const item = { callId, tool, args, timestamp: Date.now() };
  pendingMcpCalls.push(item);

  // Wait up to 6 seconds for frontend viewer response
  const startTime = Date.now();
  const checkInterval = 80;
  const timeoutMs = 6000;

  const waitPromise = new Promise((resolve) => {
    const timer = setInterval(() => {
      if (mcpCallResults.has(callId)) {
        clearInterval(timer);
        const result = mcpCallResults.get(callId);
        mcpCallResults.delete(callId);
        resolve(result);
      } else if (Date.now() - startTime > timeoutMs) {
        clearInterval(timer);
        resolve({
          success: false,
          error: "Timeout waiting for BIM BAM viewer response. Ensure BIM BAM is open in your browser."
        });
      }
    }, checkInterval);
  });

  const responseData = await waitPromise;
  res.json(responseData);
});

app.get('/api/mcp/poll', (req, res) => {
  if (pendingMcpCalls.length > 0) {
    const nextCall = pendingMcpCalls.shift();
    return res.json({ call: nextCall });
  }
  res.json({ call: null });
});

app.post('/api/mcp/result', (req, res) => {
  const { callId, result } = req.body;
  if (callId) {
    mcpCallResults.set(callId, result || { success: true });
    if (mcpCallResults.size > 100) {
      const keys = Array.from(mcpCallResults.keys());
      for (let i = 0; i < 20; i++) mcpCallResults.delete(keys[i]);
    }
  }
  res.json({ success: true });
});

const server = app.listen(Number(PORT), process.env.BIM_BAM_HOST || 'localhost', () => {
  const port = server.address().port;
  console.log(`[Server] Express backend listening on port ${port}`);
  process.parentPort?.postMessage(port);
});

