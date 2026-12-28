# API Endpoint Validation Tool

## Purpose
Validates all API endpoints for common configuration and import issues before deployment, catching multiple errors at once instead of discovering them one-by-one in production.

## Usage
```bash
npm run validate:api
```

## What It Checks

The script is `scripts/validate-api-endpoints.js`. It exits 1 when there is at least one error and 0 otherwise; warnings never change the exit code. `tests/validate-api-endpoints.test.js` runs it on the whole tree with the unit tests, so an error fails the "Tests" workflow. It is not part of `npm run build`.

### Errors

**`function.json`**, for every folder under `api/`, recursively (except `_shared`, `cross-platform`, `config`, `node_modules` and hidden folders):
1. **Missing `function.json`** in a folder that holds any `.js` file: Azure ignores the folder. A parent folder with no `index.js` whose functions are in subfolders, such as `api/org-purge/`, is fine.
2. **Invalid JSON,** or a file that cannot be read.
3. **`scriptFile` points to a missing file** (default `index.js`).
4. **No `bindings` array.**
5. **An `httpTrigger` without an `http` output binding,** or with a route that starts with `admin`: Azure reserves `/admin/*`.

**The handler file** (`index.js`, and any `scriptFile`):
6. **A deprecated import:** `checkOrgMembership` (use `ensureMembership`), `../_shared/supabase-tenant.js` (use `createSingleClient(env)` and `withOrgScope`), `_shared/storage-drivers` (use `../cross-platform/storage-drivers/index.js`).
7. **A wrong storage-drivers import path.**
8. **A wrong handler signature:** an `export default async function` whose first two parameters are not `(context, req)`.
9. **CommonJS `require()`** instead of ES `import`.
10. **A named import from `parse-multipart-data`** (a CommonJS module; use the default import).
11. **A named import from `../_shared/org-bff.js` that the module does not export.** The export list is read from the file at run time.
12. **`.role` read from a result of `ensureMembership`**, which returns the role string itself.
13. **An `ensureMembership` call outside a `try`:** it throws when the query fails, and the answer must be a tracked 500.

**Shared modules:** `api/cross-platform/storage-drivers/index.js` must export `getStorageDriver`.

### Warnings

- A handler with a single parameter.
- A named import from other CommonJS packages.
- `crypto.randomUUID()` (prefer the database default `gen_random_uuid()`).
- No `httpTrigger` binding, an `httpTrigger` without `methods`, or without `route`.

## Common Issues Detected

### Issue: Missing function.json
**Error Message:**
```
api/my-endpoint/: Missing function.json. Azure will ignore this endpoint.
```

**Fix:**
Create `function.json` with HTTP bindings:
```json
{
  "bindings": [
    {
      "authLevel": "anonymous",
      "type": "httpTrigger",
      "direction": "in",
      "name": "req",
      "methods": ["get", "post"],
      "route": "my-endpoint"
    },
    {
      "type": "http",
      "direction": "out",
      "name": "res"
    }
  ]
}
```

### Issue: Invalid JSON in function.json
**Error Message:**
```
api/my-endpoint/function.json: Invalid JSON - Expected double-quoted property name in JSON at position 129. Check for trailing commas or syntax errors.
```

**Fix:**
Remove trailing commas and ensure valid JSON syntax:
```json
// ❌ Invalid (trailing comma)
{
  "methods": ["get"],
}

// ✅ Valid
{
  "methods": ["get"]
}
```

### Issue: scriptFile Mismatch
**Error Message:**
```
api/my-endpoint/function.json: scriptFile "./main.js" not found. Expected file at api/my-endpoint/./main.js
```

**Fix Option 1:** Rename your file to match scriptFile:
```bash
mv api/my-endpoint/index.js api/my-endpoint/main.js
```

**Fix Option 2:** Update function.json to match existing file:
```json
{
  "scriptFile": "./index.js",
  "bindings": [...]
}
```

**Fix Option 3:** Remove scriptFile (defaults to index.js):
```json
{
  "bindings": [...]
}
```

## Example Output

### Success
```
🔍 Validating API endpoints...

📊 Validation Results:

✅ All checks passed! No issues found.

Validated:
  ✓ Import paths and exports
  ✓ Handler signatures
  ✓ function.json configuration
  ✓ scriptFile alignment
  ✓ JSON validity
  ✓ HTTP bindings
```

### With Errors
```
🔍 Validating API endpoints...

📊 Validation Results:

❌ ERRORS (3):
  1. api/test-missing-config/: Missing function.json. Azure will ignore this endpoint.
  2. api/test-invalid-json/function.json: Invalid JSON - Expected double-quoted property name in JSON at position 129. Check for trailing commas or syntax errors.
  3. api/test-wrong-scriptfile/function.json: scriptFile "./main.js" not found. Expected file at api/test-wrong-scriptfile/./main.js

⚠️  WARNINGS (2):
  1. api\instructor-files\index.js: Uses crypto.randomUUID(). Consider using database DEFAULT gen_random_uuid() instead
  2. api\org-documents\index.js: ensureMembership call not wrapped in try-catch for error handling

❌ Validation failed. Fix errors before deploying.

Common fixes:
  • Missing function.json: Create function.json with HTTP bindings
  • Invalid JSON: Remove trailing commas, check syntax
  • scriptFile mismatch: Rename file or update function.json
  • Missing bindings: Add httpTrigger and http output bindings
```

## How It Works

1. **Azure Functions Configuration Validation**
   - Scans all endpoint directories for `function.json` files
   - Parses JSON and validates syntax (catches trailing commas, etc.)
   - Verifies `scriptFile` points to an existing file
   - Checks for required HTTP bindings (trigger + output)
   - Validates methods array and route configuration

2. **Dynamic Export Detection**
   - Reads actual exports from shared modules at runtime
   - Extracts `export function`, `export const`, and `export { ... }` declarations
   - The shared modules it reads, and the deprecated imports, are fixed lists in the script: update them when a shared module or a replacement changes

3. **Pattern Matching**
   - Uses regex to parse import statements and handler signatures
   - Detects CommonJS `require()` usage in ES modules
   - Identifies deprecated patterns

4. **Comprehensive Scanning**
   - Recursively scans all `/api/**` directories
   - Validates every `index.js` endpoint file
   - Checks critical shared modules exist

## Integration in Workflow

### Before Deployment
```bash
# Check for API issues
npm run validate:api

# Errors: fix them (or check them against #72's known list) before merging
# Warnings: review
```

Deployment is from `main` and needs the owner's approval (`AGENTS.md`, "Hard limits").

### In CI/CD
The `integrity-checks` workflow runs `lint:api`, `lint:sql`, `lint:api-responses:strict-ux`, `lint:upsert-conflicts` and `lint:error-tracking:strict`. Adding this endpoint validator is a decision for after [#72](https://github.com/yosefshaked/Reinex/issues/72), once a valid tree exits 0.

## Benefits

1. **Catch Multiple Issues At Once**
   - No more fix-deploy-fail-fix-deploy cycle
   - See all problems in one run

2. **Prevent Silent Deployment Failures**
   - Missing `function.json` → Azure ignores endpoint silently
   - Invalid JSON → Deployment succeeds but endpoint fails at runtime
   - scriptFile mismatch → Function crashes on first invocation
   - All caught before you push to Azure

3. **Prevent Production Errors**
   - Import errors caught before Azure deployment
   - Parameter order issues detected locally
   - CommonJS/ESM conflicts identified early

4. **Enforce Best Practices**
   - Warnings guide developers to better patterns
   - Deprecation notices prevent technical debt

5. **Fast Feedback**
   - Runs in seconds locally
   - No need to deploy to discover issues
   - Complete error list in single run
