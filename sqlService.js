const { spawn } = require('child_process');
const config = require('./config');

/**
 * Executes a query against SQL Server using Windows Trusted Connection
 * @param {string} query SQL query to execute
 * @param {string} [connectionString] Optional dynamic connection string
 * @returns {Promise<Array<object>>}
 */
function querySQL(query, connectionString) {
  let connStr = (connectionString && connectionString.trim())
    ? connectionString.trim()
    : config.getConfig().connectionString;

  if (!/pooling\s*=/i.test(connStr)) {
    connStr = connStr.replace(/;?\s*$/, ';Pooling=false;');
  }

  return new Promise((resolve, reject) => {
    const psScript = `
      [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
      $OutputEncoding = [System.Text.Encoding]::UTF8
      $connString = @"
${connStr.replace(/"/g, '`"')}
"@
      try {
        $conn = New-Object System.Data.SqlClient.SqlConnection($connString)
        $conn.Open()
        $cmd = $conn.CreateCommand()
        $cmd.CommandText = @"
${query.replace(/[`$"]/g, '`$&')}
"@
        $adapter = New-Object System.Data.SqlClient.SqlDataAdapter($cmd)
        $dt = New-Object System.Data.DataTable
        $adapter.Fill($dt) | Out-Null
        $conn.Close()

        if ($dt.Rows.Count -eq 0) {
          Write-Output "[]"
        } else {
          $rows = @()
          foreach ($r in $dt.Rows) {
            $item = [ordered]@{}
            foreach ($col in $dt.Columns) {
              $v = $r[$col]
              if ($null -eq $v -or $v -is [System.DBNull]) {
                $item[$col.ColumnName] = ""
              } elseif ($v -is [byte[]]) {
                $item[$col.ColumnName] = [System.Convert]::ToBase64String($v)
              } elseif ($v -is [System.DateTime]) {
                $item[$col.ColumnName] = $v.ToString("yyyy-MM-dd HH:mm:ss")
              } else {
                $item[$col.ColumnName] = [string]$v
              }
            }
            $rows += [PSCustomObject]$item
          }
          $json = $rows | ConvertTo-Json -Compress -Depth 5
          $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
          Write-Output ([System.Convert]::ToBase64String($bytes))
        }
      } catch {
        Write-Error $_.Exception.Message
        exit 1
      }
    `;

    const ps = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-Command', psScript
    ], { windowsHide: true });

    const stdoutChunks = [];
    const stderrChunks = [];

    ps.stdout.on('data', (d) => { stdoutChunks.push(d); });
    ps.stderr.on('data', (d) => { stderrChunks.push(d); });

    ps.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

      if (code !== 0) {
        return reject(new Error(stderr || `PowerShell exited with code ${code}`));
      }
      try {
        if (!stdout || stdout === '[]') return resolve([]);
        const jsonStr = (stdout.startsWith('{') || stdout.startsWith('['))
          ? stdout
          : Buffer.from(stdout, 'base64').toString('utf8');
        const parsed = JSON.parse(jsonStr);
        resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch (err) {
        reject(new Error(`Failed to parse SQL output as JSON: ${err.message}`));
      }
    });

    ps.on('error', reject);
  });
}

/**
 * Tests connection to SQL Server
 */
async function testConnection(connectionString) {
  try {
    const res = await querySQL('SELECT @@VERSION as version, DB_NAME() as database_name', connectionString);
    return {
      success: true,
      database: res[0]?.database_name || 'Connected',
      version: res[0]?.version,
      data: res[0]
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Strips a column name to safe characters only: letters, digits, underscores, spaces.
 * Returns null if the result is empty — used to prevent SQL injection via config values.
 */
function sanitizeColumnName(name) {
  if (!name || typeof name !== 'string') return null;
  const clean = name.trim().replace(/[^\w\s]/g, '').trim();
  return clean || null;
}

/**
 * Fetches all column names and data types for a given table from INFORMATION_SCHEMA.
 * Used to populate the column mapping dropdowns in Connection Settings.
 */
async function getTableColumns({ connString, tableName } = {}) {
  const activeConn = connString || config.getConfig().connectionString;
  const cleanTable = (tableName || '').trim().replace(/[\[\];]/g, '');
  if (!cleanTable) return { success: false, error: 'Table name is required.', columns: [] };

  const safeTable = cleanTable.replace(/'/g, "''");
  const query = `
    SELECT COLUMN_NAME, DATA_TYPE
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_NAME = '${safeTable}'
    ORDER BY ORDINAL_POSITION
  `;
  try {
    const rows = await querySQL(query, activeConn);
    return { success: true, columns: rows };
  } catch (error) {
    return { success: false, error: error.message, columns: [] };
  }
}

/**
 * Normalizes any date string (YYYY-MM-DD or DD/MM/YYYY) to SQL format YYYY-MM-DD
 */
function normalizeDate(d) {
  if (!d) return null;
  const str = String(d).trim();
  const ymd = str.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  const dmy = str.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  return str.split(' ')[0];
}

/**
 * Fetches branch effective posting date
 */
async function getBranchInfo({ connString, tableName = 'branch_info', limit = 1 } = {}) {
  const cleanTable = tableName.trim().replace(/[\[\];]/g, '');
  try {
    const query = `
      SELECT TOP ${limit}
        CONVERT(VARCHAR(10), ZATCA_POST_EFFECTIVE, 120) AS EffectiveDate
      FROM [${cleanTable}]
      ORDER BY ZATCA_POST_EFFECTIVE DESC
    `;
    const rows = await querySQL(query, connString);
    const date = rows?.[0]?.EffectiveDate || null;
    return { success: true, date, rows };
  } catch (error) {
    return { success: false, error: error.message, date: null, rows: [] };
  }
}

/**
 * Fetches unposted invoices grouped by Mdocnum filtered by branch effective date.
 * Mtrxdate of MasterTrx table must be equal or greater than effectiveDate of BRANCH_INFO.
 */
async function getInvoices({
  connString,
  tableName,
  limit = 50,
  branchTable = 'branch_info',
  effectiveDate
} = {}) {
  const activeConn = connString || config.getConfig().connectionString;
  const activeTable = (tableName || config.getConfig().tableName).trim().replace(/[\[\];]/g, '');

  let targetDate = effectiveDate;
  if (!targetDate) {
    const branchRes = await getBranchInfo({ connString: activeConn, tableName: branchTable });
    if (branchRes.success && branchRes.date) {
      targetDate = branchRes.date;
    }
  }

  const formattedDate = normalizeDate(targetDate);
  const dateFilter = formattedDate
    ? `AND CAST(Mtrxdate AS DATE) >= '${formattedDate}'`
    : '';

  const query = `
    SELECT TOP ${limit}
      Mdocnum,
      Mdoctype,
      MAX(Mtrxdate) AS Mtrxdate,
      COALESCE(NULLIF(MAX(MtrxdateA), ''), CONVERT(VARCHAR(10), MAX(Mtrxdate), 103), '') AS MtrxdateA,
      MAX(MsupcusName) AS MsupcusName,
      MAX(vatno) AS vatno,
      MAX(INVOICE_QRCODE) AS INVOICE_QRCODE,
      MAX(INVOICE_HASHKEY) AS INVOICE_HASHKEY
    FROM [${activeTable}]
    WHERE (INVOICE_QRCODE IS NULL OR LTRIM(RTRIM(INVOICE_QRCODE)) = '')
      AND (INVOICE_HASHKEY IS NULL OR LTRIM(RTRIM(INVOICE_HASHKEY)) = '')
      ${dateFilter}
    GROUP BY Mdocnum, Mdoctype
    ORDER BY Mdocnum DESC, Mdoctype ASC
  `;

  try {
    const rows = await querySQL(query, activeConn);
    return { success: true, effectiveDate: formattedDate || targetDate, rows };
  } catch (error) {
    return { success: false, error: error.message, effectiveDate: formattedDate || targetDate, rows: [] };
  }
}

/**
 * Fetches line items for a specific Mdocnum using explicitly configured column names.
 *
 * Required params (from Connection Settings config):
 *   - unitPriceColumn:      e.g. "Munitprice"
 *   - saleQuantityColumn:   e.g. "Outqty"  or "Msaleqty"
 *   - returnQuantityColumn: e.g. "Inqty"   or "Mretqty"
 *
 * Returns an error if any column mapping is missing.
 * All three are aliased to UnitPrice / SaleQty / ReturnQty so the
 * rest of the app never references raw client-specific column names.
 *
 * VAT deduction (vatIncludedPrice flag) is intentionally NOT applied here —
 * it is applied in the payload builder in App.vue after the rows are returned.
 */
async function getInvoiceItems({ docnum, docType, connString, tableName, unitPriceColumn, saleQuantityColumn, returnQuantityColumn } = {}) {
  const activeConn = connString || config.getConfig().connectionString;
  const activeTable = (tableName || config.getConfig().tableName).trim().replace(/[\[\];]/g, '');

  // Resolve from params first, fall back to saved config
  const cfg = config.getConfig();
  const priceCol   = sanitizeColumnName(unitPriceColumn    ?? cfg.unitPriceColumn);
  const saleQtyCol = sanitizeColumnName(saleQuantityColumn ?? cfg.saleQuantityColumn);
  const retQtyCol  = sanitizeColumnName(returnQuantityColumn ?? cfg.returnQuantityColumn);

  // Hard guard: all three column names must be configured
  const missing = [
    !priceCol   && 'Unit Price Column',
    !saleQtyCol && 'Sale Quantity Column',
    !retQtyCol  && 'Return Quantity Column'
  ].filter(Boolean);

  if (missing.length) {
    return {
      success: false,
      error: `Column mapping incomplete. Configure the following in Connection Settings: ${missing.join(', ')}.`,
      rows: []
    };
  }

  const cleanDocnum  = String(docnum).replace(/'/g, "''").trim();
  const cleanDocType = docType ? String(docType).replace(/'/g, "''").trim().toUpperCase() : '';

  const typeFilter = cleanDocType
    ? cleanDocType === 'RET'
      ? `AND UPPER(LTRIM(RTRIM(Mdoctype))) = 'RET'`
      : `AND (Mdoctype IS NULL OR UPPER(LTRIM(RTRIM(Mdoctype))) != 'RET')`
    : '';

  // Single query with fixed aliases — callers always read r.SaleQty, r.ReturnQty, r.UnitPrice
  const query = `
    SELECT
      Mitemname,
      [${saleQtyCol}]  AS SaleQty,
      [${retQtyCol}]   AS ReturnQty,
      [${priceCol}]    AS UnitPrice,
      Mdoctype,
      Mrefnumber,
      Des,
      remarks,
      CONVERT(VARCHAR(10), Mtrxdate, 120) AS TrxDate,
      CONVERT(VARCHAR(8), GETDATE(), 108) AS TrxTime,
      YEAR(Mtrxdate)                      AS TrxYear
    FROM [${activeTable}]
    WHERE Mdocnum = '${cleanDocnum}'
      ${typeFilter}
  `;

  try {
    const rows = await querySQL(query, activeConn);
    return { success: true, rows };
  } catch (error) {
    return { success: false, error: error.message, rows: [] };
  }
}

/**
 * Updates INVOICE_QRCODE and INVOICE_HASHKEY for the given Mdocnum and optional docType
 */
async function updateInvoiceRecord({ docnum, docType, qrCode, hashKey, connString, tableName } = {}) {
  const activeConn = connString || config.getConfig().connectionString;
  const activeTable = (tableName || config.getConfig().tableName).trim().replace(/[\[\];]/g, '');
  const cleanDocnum = String(docnum).replace(/'/g, "''").trim();
  const cleanQr = String(qrCode || '').replace(/'/g, "''");
  const cleanHash = String(hashKey || '').replace(/'/g, "''");
  const cleanDocType = docType ? String(docType).replace(/'/g, "''").trim().toUpperCase() : '';

  const typeFilter = cleanDocType
    ? cleanDocType === 'RET'
      ? `AND UPPER(LTRIM(RTRIM(Mdoctype))) = 'RET'`
      : `AND (Mdoctype IS NULL OR UPPER(LTRIM(RTRIM(Mdoctype))) != 'RET')`
    : '';

  const query = `
    UPDATE [${activeTable}]
    SET INVOICE_QRCODE = '${cleanQr}',
        INVOICE_HASHKEY = '${cleanHash}'
    WHERE Mdocnum = '${cleanDocnum}'
      ${typeFilter}
  `;

  try {
    await querySQL(query, activeConn);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Logs verification error into E_INVOICE_ERROR table.
 * Column E_INV_XML stores the error log / response.
 */
async function logInvoiceError({ docnum, docType, branchId, errorLog, connString } = {}) {
  const activeConn = connString || config.getConfig().connectionString;
  const cleanDoc = docnum ? String(docnum).replace(/\D/g, '') : null;
  const cleanDocType = docType ? `'${String(docType).slice(0, 4).replace(/'/g, "''")}'` : 'NULL';
  const cleanBranch = branchId ? `'${String(branchId).slice(0, 4).replace(/'/g, "''")}'` : 'NULL';
  const cleanLog = String(typeof errorLog === 'object' ? JSON.stringify(errorLog) : errorLog || '')
    .replace(/'/g, "''");

  const query = `
    INSERT INTO [E_INVOICE_ERROR] (DOCNO, BRN_ID, DOC_TYPE, E_INV_XML)
    VALUES (${cleanDoc || 'NULL'}, ${cleanBranch}, ${cleanDocType}, '${cleanLog}')
  `;

  try {
    await querySQL(query, activeConn);
    console.log(`[E_INVOICE_ERROR] Logged error for Doc #${docnum} (${docType}) to E_INVOICE_ERROR`);
    return { success: true };
  } catch (error) {
    console.error('[E_INVOICE_ERROR] Failed to log error to DB:', error.message);
    return { success: false, error: error.message };
  }
}

module.exports = {
  querySQL,
  testConnection,
  getTableColumns,
  getInvoices,
  getBranchInfo,
  getInvoiceItems,
  updateInvoiceRecord,
  logInvoiceError
};
