param(
    [Parameter(Mandatory = $true)] [string] $ArchivePath,
    [Parameter(Mandatory = $true)] [string] $ObjectKey,
    [Parameter(Mandatory = $true)] [string] $Bucket,
    [Parameter(Mandatory = $true)] [string] $EndpointUrl,
    [Parameter(Mandatory = $true)] [string] $RecoveryProfile,
    [Parameter(Mandatory = $true)] [string] $AgeIdentityPath,
    [Parameter(Mandatory = $true)] [string] $DisposableDatabaseUrl,
    [Parameter(Mandatory = $true)] [string] $EvidencePath,
    [string] $AwsExecutable = "aws",
    [string] $AgeExecutable = "age",
    [string] $PgRestoreExecutable = "pg_restore",
    [string] $PsqlExecutable = "psql",
    [string] $PythonExecutable = "python",
    [string] $RepositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")),
    [int] $FreshnessSeconds = 172800
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
if ($FreshnessSeconds -le 0) { throw "FreshnessSeconds must be positive" }

function Invoke-Checked([string] $Executable, [string[]] $Arguments, [string] $Label) {
    $output = & $Executable @Arguments 2>$null
    if ($LASTEXITCODE -ne 0) { throw "$Label failed" }
    return ($output -join "`n")
}

function Require-File([string] $Path, [string] $Label) {
    $item = Get-Item -LiteralPath $Path -Force
    if (-not $item.PSIsContainer -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $item }
    throw "$Label is not a regular non-reparse file"
}

$archive = Require-File $ArchivePath "archive"
$identity = Require-File $AgeIdentityPath "age identity"
$archiveName = $archive.Name
if ($archiveName -notmatch '^clashcookies-prod-(?<backupId>[A-Za-z0-9._-]+)\.dump\.age$') { throw "archive filename does not contain a canonical backup identity" }
$backupId = $Matches.backupId
if ((Split-Path -Leaf $ObjectKey) -ne $archiveName) { throw "object key does not name the retained archive" }

$archiveHash = (Get-FileHash -LiteralPath $archive.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
$headJson = Invoke-Checked $AwsExecutable @("s3api", "head-object", "--bucket", $Bucket, "--key", $ObjectKey, "--endpoint-url", $EndpointUrl, "--profile", $RecoveryProfile, "--output", "json") "read-only backup object inspection"
$head = $headJson | ConvertFrom-Json
$objectHash = [string] $head.Metadata.sha256
$objectBytes = [int64] $head.ContentLength
if ($objectHash -notmatch '^[0-9a-fA-F]{64}$' -or $objectBytes -lt 1) { throw "retained backup object metadata is incomplete" }
if ($objectHash.ToLowerInvariant() -ne $archiveHash -or $objectBytes -ne $archive.Length) { throw "retained archive bytes do not match immutable object metadata" }

$temporaryRoot = Join-Path ([IO.Path]::GetTempPath()) ("clashcookies-recovery-" + [Guid]::NewGuid().ToString("N"))
$dumpPath = Join-Path $temporaryRoot ($backupId + ".dump")
$createdAt = [DateTime]::UtcNow
try {
    New-Item -ItemType Directory -Path $temporaryRoot -Force | Out-Null
    Invoke-Checked $AgeExecutable @("-d", "-i", $identity.FullName, "-o", $dumpPath, $archive.FullName) "off-host archive decryption" | Out-Null
    Require-File $dumpPath "decrypted dump" | Out-Null
    Invoke-Checked $PgRestoreExecutable @("--list", $dumpPath) "PostgreSQL archive inspection" | Out-Null
    Invoke-Checked $PgRestoreExecutable @("--dbname=$DisposableDatabaseUrl", "--no-owner", "--no-acl", "--exit-on-error", "--single-transaction", $dumpPath) "disposable PostgreSQL restore" | Out-Null

    $identityRows = Invoke-Checked $PsqlExecutable @(
        "--no-password", "--no-psqlrc", "--dbname=$DisposableDatabaseUrl", "--tuples-only", "--no-align", "--field-separator=|", "--set=ON_ERROR_STOP=1",
        "--command=SELECT current_database(), current_schema(), COALESCE(inet_server_addr()::text, 'local'), inet_server_port(), current_setting('server_version');"
    ) "disposable database identity inspection"
    $fields = @($identityRows.Trim() -split '\|')
    if ($fields.Count -ne 5 -or [string]::IsNullOrWhiteSpace($fields[0]) -or [string]::IsNullOrWhiteSpace($fields[1]) -or [string]::IsNullOrWhiteSpace($fields[2]) -or [string]::IsNullOrWhiteSpace($fields[3]) -or [string]::IsNullOrWhiteSpace($fields[4])) { throw "disposable database identity response is malformed" }
    $server = @{ database = $fields[0]; schema = $fields[1]; server_address = $fields[2]; server_port = [int] $fields[3]; server_version = $fields[4] } | ConvertTo-Json -Compress
    $oldUrl = $env:CLASHCOOKIES_RECOVERY_DATABASE_URL
    $oldServer = $env:CLASHCOOKIES_RECOVERY_DATABASE_SERVER
    try {
        $env:CLASHCOOKIES_RECOVERY_DATABASE_URL = $DisposableDatabaseUrl
        $env:CLASHCOOKIES_RECOVERY_DATABASE_SERVER = $server
        $identityCode = "import json,os,sys; sys.path.insert(0, r'$RepositoryRoot\scripts'); import migration_compatibility as m; print(m.database_identity(os.environ['CLASHCOOKIES_RECOVERY_DATABASE_URL'], server=json.loads(os.environ['CLASHCOOKIES_RECOVERY_DATABASE_SERVER'])))"
        $databaseIdentity = (Invoke-Checked $PythonExecutable @("-c", $identityCode) "canonical database identity calculation").Trim()
    } finally {
        if ($null -eq $oldUrl) { Remove-Item Env:CLASHCOOKIES_RECOVERY_DATABASE_URL -ErrorAction SilentlyContinue } else { $env:CLASHCOOKIES_RECOVERY_DATABASE_URL = $oldUrl }
        if ($null -eq $oldServer) { Remove-Item Env:CLASHCOOKIES_RECOVERY_DATABASE_SERVER -ErrorAction SilentlyContinue } else { $env:CLASHCOOKIES_RECOVERY_DATABASE_SERVER = $oldServer }
    }
    if ($databaseIdentity -notmatch '^[0-9a-f]{64}$') { throw "canonical database identity calculation returned malformed output" }
    $evidence = [ordered]@{
        contract = "clashcookies.windows-disposable-restore-observation"
        version = 1
        source = "owner-operated-windows-disposable-restore"
        status = "verified"
        backup = [ordered]@{
            backupId = $backupId
            archivePath = $archive.FullName
            archiveSha256 = $archiveHash
            archiveBytes = [int64] $archive.Length
            objectKey = $ObjectKey
            objectSha256 = $objectHash.ToLowerInvariant()
            objectBytes = $objectBytes
        }
        restore = [ordered]@{
            status = "verified"
            mode = "disposable"
            observedAt = $createdAt.ToString("o")
            freshUntil = $createdAt.AddSeconds($FreshnessSeconds).ToString("o")
            databaseIdentitySha256 = $databaseIdentity
            pgRestoreList = "verified"
            transactionalRestore = "verified"
        }
    }
    $json = $evidence | ConvertTo-Json -Depth 8 -Compress
    $canonical = ($json | & $PythonExecutable -c "import json,sys; print(json.dumps(json.load(sys.stdin), ensure_ascii=True, sort_keys=True, separators=(',',':')))" 2>$null).Trim()
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($canonical)) { throw "canonical recovery evidence serialization failed" }
    $outputFullPath = [IO.Path]::GetFullPath($EvidencePath)
    $outputParent = Split-Path -Parent $outputFullPath
    New-Item -ItemType Directory -Path $outputParent -Force | Out-Null
    [IO.File]::WriteAllText($outputFullPath, $canonical + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
    Write-Output $EvidencePath
} finally {
    if (Test-Path -LiteralPath $temporaryRoot) { Remove-Item -LiteralPath $temporaryRoot -Recurse -Force -ErrorAction SilentlyContinue }
}
