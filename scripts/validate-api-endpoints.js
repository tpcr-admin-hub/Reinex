/**
 * API Endpoint Validation Script
 * Validates all API endpoints for common issues before deployment:
 * - Import path correctness
 * - Export name correctness
 * - Handler signature (context, req) for Azure Functions v4
 * - Required dependencies existence
 * - Azure Functions configuration (function.json)
 * - scriptFile alignment with actual files
 * - Valid JSON in function.json
 */

import { readdir, readFile, access } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const API_DIR = join(__dirname, '../api');

// Will be populated dynamically
const VALID_EXPORTS = {};

const STORAGE_DRIVERS_PATH = '../cross-platform/storage-drivers/index.js';
const DEPRECATED_IMPORTS = {
  'checkOrgMembership': 'Use ensureMembership instead',
  '../_shared/supabase-tenant.js': 'Use createSingleClient(env) from org-bff.js for the client and withOrgScope(client, table, orgId) for tenant tables',
  '_shared/storage-drivers': 'Use ../cross-platform/storage-drivers/index.js instead',
};

const errors = [];
const warnings = [];

/**
 * Dynamically extract exports from a JavaScript module file
 */
async function extractExports(filePath) {
  try {
    const content = await readFile(filePath, 'utf-8');
    const exports = [];

    // Match export function/async function declarations
    const functionMatches = content.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g);
    for (const match of functionMatches) {
      exports.push(match[1]);
    }

    // Match export const declarations
    const constMatches = content.matchAll(/export\s+const\s+(\w+)/g);
    for (const match of constMatches) {
      exports.push(match[1]);
    }

    // Match destructured exports like: export { foo, bar }
    const destructuredMatches = content.matchAll(/export\s+{\s*([^}]+)\s*}/g);
    for (const match of destructuredMatches) {
      const names = match[1].split(',').map(n => n.trim().split(/\s+as\s+/).pop().trim());
      exports.push(...names);
    }

    return exports;
  } catch {
    return [];
  }
}

/**
 * Populate VALID_EXPORTS for critical shared modules
 */
async function loadSharedModuleExports() {
  const sharedDir = join(API_DIR, '_shared');
  const criticalModules = [
    'org-bff.js',
    'supabase-admin.js',
    'audit-log.js',
    'validation.js',
    'permissions-utils.js',
    'http.js'
  ];

  for (const moduleName of criticalModules) {
    const modulePath = join(sharedDir, moduleName);
    const exports = await extractExports(modulePath);
    if (exports.length > 0) {
      VALID_EXPORTS[moduleName] = exports;
    }
  }
}

/** Line numbers of ensureMembership calls that no enclosing `try` block covers, by counting braces. */
function membershipCallsOutsideTry(content) {
  const lines = [];
  const tryDepths = [];
  let depth = 0;
  content.split('\n').forEach((line, index) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
    if (/\btry\s*\{/.test(line)) tryDepths.push(depth);
    if (/\bensureMembership\(/.test(line) && tryDepths.length === 0) lines.push(index + 1);
    for (const char of line) {
      if (char === '{') depth += 1;
      if (char === '}') depth -= 1;
      while (char === '}' && tryDepths.length && tryDepths.at(-1) >= depth) tryDepths.pop();
    }
  });
  return lines;
}

async function validateEndpoint(endpointDir, fileName) {
  const filePath = join(endpointDir, fileName);
  const content = await readFile(filePath, 'utf-8');
  const relativePath = filePath.replace(API_DIR, 'api');

  // Check for deprecated imports
  for (const [deprecated, message] of Object.entries(DEPRECATED_IMPORTS)) {
    if (content.includes(deprecated)) {
      errors.push(`${relativePath}: Uses deprecated import '${deprecated}'. ${message}`);
    }
  }

  // Check for incorrect storage driver path
  if (content.includes('storage-drivers') && !content.includes(STORAGE_DRIVERS_PATH)) {
    errors.push(`${relativePath}: Incorrect storage-drivers import path. Use '${STORAGE_DRIVERS_PATH}'`);
  }

  // Check handler signature for Azure Functions v4
  const handlerMatch = content.match(/export\s+default\s+async\s+function\s+\w*\s*\(([^)]+)\)/);
  if (handlerMatch) {
    const params = handlerMatch[1].split(',').map(p => p.trim().split(/\s+/).pop());
    if (params.length === 2) {
      if (params[0] !== 'context' || params[1] !== 'req') {
        errors.push(`${relativePath}: Incorrect handler signature. Expected (context, req), got (${params.join(', ')})`);
      }
    } else if (params.length === 1) {
      warnings.push(`${relativePath}: Handler has only one parameter. Azure Functions v4 expects (context, req)`);
    }
  }

  // Check for proper import syntax (ES modules)
  const commonjsRequire = content.match(/const\s+.*=\s+require\(/);
  if (commonjsRequire) {
    errors.push(`${relativePath}: Uses CommonJS require() instead of ES import. Convert to: import ... from '...'`);
  }

  // Check for incorrect CommonJS named imports (common Azure Functions error)
  // parse-multipart-data is a CommonJS module that must use default import
  const badMultipartImport = content.match(/import\s+{\s*parseMultipartData\s*}\s+from\s+['"]parse-multipart-data['"]/);
  if (badMultipartImport) {
    errors.push(`${relativePath}: Incorrect import for CommonJS module 'parse-multipart-data'. Use: import pkg from 'parse-multipart-data'; const { parseMultipartData } = pkg;`);
  }

  // Generic check for potential CommonJS/ESM issues with known problematic packages
  const knownCommonJSPackages = [
    'parse-multipart-data',
    // Add more known CommonJS packages here as discovered
  ];
  
  for (const pkg of knownCommonJSPackages) {
    // Match: import { anything } from 'package-name'
    const namedImportPattern = new RegExp(`import\\s+{[^}]+}\\s+from\\s+['"]${pkg}['"]`);
    if (namedImportPattern.test(content) && pkg !== 'parse-multipart-data') {
      // We already checked parse-multipart-data above with specific message
      warnings.push(`${relativePath}: Named import from '${pkg}' may fail. This is a CommonJS module - use default import instead.`);
    }
  }

  // Check for exports from org-bff.js
  if (content.includes("from '../_shared/org-bff.js'")) {
    const importMatch = content.match(/import\s+{([^}]+)}\s+from\s+['"]\.\.\/_shared\/org-bff\.js['"]/);
    if (importMatch) {
      const imports = importMatch[1].split(',').map(i => i.trim().split(/\s+as\s+/)[0]).filter(i => i.length > 0);
      const validExports = VALID_EXPORTS['org-bff.js'];
      for (const imp of imports) {
        if (!validExports.includes(imp)) {
          errors.push(`${relativePath}: Imports non-existent '${imp}' from org-bff.js. Valid exports: ${validExports.join(', ')}`);
        }
      }
    }
  }

  // Check for try-catch around ensureMembership
  if (content.includes('ensureMembership')) {
    for (const line of membershipCallsOutsideTry(content)) {
      errors.push(`${relativePath}:${line}: ensureMembership call outside a try. It throws when the query fails; answer with a tracked 500`);
    }

    // A result of ensureMembership is the role itself; a row read from org_memberships does have .role.
    const roleNames = [...content.matchAll(/(\w+)\s*=\s*await\s+ensureMembership\(/g)].map((match) => match[1]);
    if (roleNames.some((name) => new RegExp(`\\b${name}\\??\\.role\\b`).test(content))) {
      errors.push(`${relativePath}: Incorrect ensureMembership usage. It returns role string directly, not {role: string} object`);
    }
  }

  // Check for crypto.randomUUID() usage (should use database DEFAULT gen_random_uuid())
  if (content.includes('crypto.randomUUID()')) {
    warnings.push(`${relativePath}: Uses crypto.randomUUID(). Consider using database DEFAULT gen_random_uuid() instead for UUIDs`);
  }
}

async function scanDirectory(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    
    if (entry.isDirectory()) {
      // Skip node_modules and hidden directories
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
        continue;
      }
      
      // Skip special directories that aren't endpoints
      if (entry.name === '_shared' || entry.name === 'cross-platform' || entry.name === 'config') {
        continue;
      }
      
      // Check if this directory is an Azure Function endpoint
      await validateAzureFunctionConfig(fullPath, entry.name);
      
      // Recursively scan subdirectories
      await scanDirectory(fullPath);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      // Check if this is an endpoint (has index.js or function.json)
      const isEndpoint = entry.name === 'index.js';
      
      if (isEndpoint) {
        await validateEndpoint(dir, entry.name);
      }
    }
  }
}

/**
 * Validate Azure Functions configuration for an endpoint directory
 */
async function validateAzureFunctionConfig(endpointDir, dirName) {
  const functionJsonPath = join(endpointDir, 'function.json');
  const relativePath = `api/${dirName}`;
  
  // Check if function.json exists
  try {
    await access(functionJsonPath);
  } catch {
    // function.json doesn't exist - check if this looks like an endpoint directory
    try {
      const entries = await readdir(endpointDir, { withFileTypes: true });
      const files = entries.map(e => e.name);
      const hasIndexJs = files.includes('index.js');
      const hasJsFiles = files.some(f => f.endsWith('.js'));
      
      // A folder that only groups functions (api/org-purge) holds helpers and its functions are one level down.
      const groupsFunctions = !hasIndexJs && (await Promise.all(entries.filter(e => e.isDirectory())
        .map(e => access(join(endpointDir, e.name, 'function.json')).then(() => true, () => false)))).some(Boolean);

      if (hasIndexJs || (hasJsFiles && !groupsFunctions)) {
        errors.push(`${relativePath}/: Missing function.json. Azure will ignore this endpoint.`);
      }
    } catch {
      // Can't read directory, skip
    }
    return;
  }
  
  // Validate function.json is valid JSON
  let functionConfig;
  try {
    const content = await readFile(functionJsonPath, 'utf-8');
    functionConfig = JSON.parse(content);
  } catch (err) {
    if (err instanceof SyntaxError) {
      errors.push(`${relativePath}/function.json: Invalid JSON - ${err.message}. Check for trailing commas or syntax errors.`);
    } else {
      errors.push(`${relativePath}/function.json: Cannot read file - ${err.message}`);
    }
    return;
  }
  
  // Validate scriptFile alignment (default is index.js if not specified)
  const scriptFile = functionConfig.scriptFile || 'index.js';
  const scriptPath = join(endpointDir, scriptFile);
  
  try {
    await access(scriptPath);
  } catch {
    errors.push(`${relativePath}/function.json: scriptFile "${scriptFile}" not found. Expected file at ${relativePath}/${scriptFile}`);
  }
  
  // Validate bindings structure
  if (!functionConfig.bindings || !Array.isArray(functionConfig.bindings)) {
    errors.push(`${relativePath}/function.json: Missing or invalid "bindings" array`);
    return;
  }
  
  // Check for HTTP trigger
  const httpTrigger = functionConfig.bindings.find(b => b.type === 'httpTrigger');
  if (!httpTrigger) {
    warnings.push(`${relativePath}/function.json: No httpTrigger binding found. Is this intentional?`);
  } else {
    // Validate HTTP trigger has methods
    if (!httpTrigger.methods || !Array.isArray(httpTrigger.methods) || httpTrigger.methods.length === 0) {
      warnings.push(`${relativePath}/function.json: HTTP trigger has no methods defined`);
    }
    
    // Azure reserves /admin/*
    if (/^\/?admin/i.test(httpTrigger.route || '')) {
      errors.push(`${relativePath}/function.json: Route "${httpTrigger.route}" starts with "admin", which Azure reserves`);
    }

    // Validate route is defined
    if (!httpTrigger.route) {
      warnings.push(`${relativePath}/function.json: HTTP trigger has no route defined (will use default)`);
    }
  }
  
  // Check for HTTP output binding
  const httpOutput = functionConfig.bindings.find(b => b.type === 'http' && b.direction === 'out');
  if (httpTrigger && !httpOutput) {
    errors.push(`${relativePath}/function.json: Has httpTrigger but missing http output binding`);
  }
}


async function checkStorageDrivers() {
  const storageDriverPath = join(API_DIR, 'cross-platform/storage-drivers/index.js');
  try {
    const content = await readFile(storageDriverPath, 'utf-8');
    if (!content.includes('export function getStorageDriver')) {
      errors.push('cross-platform/storage-drivers/index.js: Missing getStorageDriver export');
    }
  } catch {
    errors.push(`cross-platform/storage-drivers/index.js: File not found or not readable`);
  }
}

async function main() {
  console.log('🔍 Validating API endpoints...\n');

  try {
    // First, load actual exports from shared modules
    await loadSharedModuleExports();
    
    // Scan all API directories
    await scanDirectory(API_DIR);
    
    // Check critical shared modules
    await checkStorageDrivers();

    // Report results
    console.log('📊 Validation Results:\n');
    
    if (errors.length === 0 && warnings.length === 0) {
      console.log('✅ All checks passed! No issues found.\n');
      console.log('Validated:');
      console.log('  ✓ Import paths and exports');
      console.log('  ✓ Handler signatures');
      console.log('  ✓ function.json configuration');
      console.log('  ✓ scriptFile alignment');
      console.log('  ✓ JSON validity');
      console.log('  ✓ HTTP bindings\n');
      process.exit(0);
    }

    if (errors.length > 0) {
      console.log(`❌ ERRORS (${errors.length}):`);
      errors.forEach((err, i) => console.log(`  ${i + 1}. ${err}`));
      console.log('');
    }

    if (warnings.length > 0) {
      console.log(`⚠️  WARNINGS (${warnings.length}):`);
      warnings.forEach((warn, i) => console.log(`  ${i + 1}. ${warn}`));
      console.log('');
    }

    if (errors.length > 0) {
      console.log('❌ Validation failed. Fix errors before deploying.\n');
      console.log('Common fixes:');
      console.log('  • Missing function.json: Create function.json with HTTP bindings');
      console.log('  • Invalid JSON: Remove trailing commas, check syntax');
      console.log('  • scriptFile mismatch: Rename file or update function.json');
      console.log('  • Missing bindings: Add httpTrigger and http output bindings\n');
      process.exit(1);
    } else {
      console.log('✅ No critical errors. Warnings should be reviewed.\n');
      process.exit(0);
    }

  } catch (err) {
    console.error('💥 Validation script failed:', err);
    process.exit(1);
  }
}

main();
