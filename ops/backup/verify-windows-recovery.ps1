param(
    [Parameter(Mandatory = $true)] [string] $ArchivePath,
    [Parameter(Mandatory = $true)] [string] $ObjectKey,
    [Parameter(Mandatory = $true)] [string] $Bucket,
    [Parameter(Mandatory = $true)] [string] $EndpointUrl,
    [Parameter(Mandatory = $true)] [string] $RecoveryProfile,
    [Parameter(Mandatory = $true)] [string] $AgeIdentityPath,
    [Parameter(Mandatory = $true)] [string] $DisposableDatabaseUrl,
    [Parameter(Mandatory = $true)] [string] $DisposableDataDirectory,
    [Parameter(Mandatory = $true)] [ValidatePattern('^[0-9a-fA-F]{64}$')] [string] $SourceDatabaseIdentitySha256,
    [Parameter(Mandatory = $true)] [string] $EvidencePath,
    [string] $AwsExecutable = "aws",
    [string] $AgeExecutable = "age",
    [string] $PgRestoreExecutable = "pg_restore",
    [string] $PsqlExecutable = "psql",
    [string] $PgCtlExecutable = "pg_ctl",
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

function Require-DisposableCluster([string] $Path) {
    $full = [IO.Path]::GetFullPath($Path)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not $full.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "disposable data directory must be under the Windows temporary directory" }
    $item = Get-Item -LiteralPath $full -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "disposable data directory is not a regular private directory" }
    $marker = Join-Path $full ".clashcookies-disposable-recovery"
    $markerItem = Require-File $marker "disposable cluster marker"
    if ((Get-Content -LiteralPath $markerItem.FullName -Raw) -ne "clashcookies-disposable-recovery-v1`n") { throw "disposable cluster marker is invalid" }
    return $full
}

function Require-LoopbackDatabase([string] $Url) {
    try { $uri = [Uri] $Url } catch { throw "disposable database URL is malformed" }
    if ($uri.Scheme -notin @("postgres", "postgresql") -or $uri.Host -notin @("localhost", "127.0.0.1", "::1")) { throw "disposable database URL must target loopback" }
    $databaseName = $uri.AbsolutePath.Trim('/')
    if ($databaseName -notmatch '^clashcookies-recovery-[A-Za-z0-9_-]+$') { throw "disposable database name is not dedicated to recovery" }
    if ($uri.Query -match '(?i)(^|[?&])schema=([^&]+)' -and $Matches[2] -ne 'public') { throw "disposable database schema must be public" }
    return @{ Uri = $uri; Database = $databaseName }
}

$archive = Require-File $ArchivePath "archive"
$identity = Require-File $AgeIdentityPath "age identity"
$disposableDataDirectory = Require-DisposableCluster $DisposableDataDirectory
$disposable = Require-LoopbackDatabase $DisposableDatabaseUrl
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
$canonical = $null
try {
    New-Item -ItemType Directory -Path $temporaryRoot -Force | Out-Null
    $clusterStatus = & $PgCtlExecutable "status" "-D" $disposableDataDirectory 2>$null
    if ($LASTEXITCODE -ne 0) { throw "marked disposable PostgreSQL cluster is not running" }
    $preflightRows = Invoke-Checked $PsqlExecutable @(
        "--no-password", "--no-psqlrc", "--dbname=$DisposableDatabaseUrl", "--tuples-only", "--no-align", "--field-separator=|", "--set=ON_ERROR_STOP=1",
        "--command=SELECT current_database(), current_schema(), COALESCE(inet_server_addr()::text, 'local'), inet_server_port(), current_setting('server_version'), current_setting('data_directory'), (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f','S','I'));"
    ) "disposable PostgreSQL isolation inspection"
    $preflight = @($preflightRows.Trim() -split '\|')
    $observedDataDirectory = ([IO.Path]::GetFullPath($preflight[5])).Replace('/', '\').TrimEnd('\')
    $expectedDataDirectory = $disposableDataDirectory.Replace('/', '\').TrimEnd('\')
    if ($preflight.Count -ne 7 -or $preflight[0] -ne $disposable.Database -or $preflight[1] -ne 'public' -or $preflight[2] -notin @('127.0.0.1', '127.0.0.1/32', '::1', '::1/128', 'local') -or [string]::IsNullOrWhiteSpace($preflight[3]) -or [string]::IsNullOrWhiteSpace($preflight[4]) -or $observedDataDirectory -ne $expectedDataDirectory -or $preflight[6] -ne '0') { throw "disposable PostgreSQL isolation inspection failed" }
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
        source = [ordered]@{
            authority = "existing-production-wrapper-operational-preflight"
            databaseIdentitySha256 = $SourceDatabaseIdentitySha256.ToLowerInvariant()
        }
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
            destinationDatabaseIdentitySha256 = $databaseIdentity
            pgRestoreList = "verified"
            transactionalRestore = "verified"
        }
    }
    $json = $evidence | ConvertTo-Json -Depth 8 -Compress
    $canonical = ($json | & $PythonExecutable -c "import json,sys; print(json.dumps(json.load(sys.stdin), ensure_ascii=True, sort_keys=True, separators=(',',':')))" 2>$null).Trim()
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($canonical)) { throw "canonical recovery evidence serialization failed" }
} finally {
    $cleanupFailure = $null
    try {
        if (Test-Path -LiteralPath $temporaryRoot) { Remove-Item -LiteralPath $temporaryRoot -Recurse -Force -ErrorAction Stop }
        if (Test-Path -LiteralPath $temporaryRoot) { throw "temporary plaintext recovery directory remains after cleanup" }
    } catch { $cleanupFailure = $_ }
    $clusterStopped = $false
    try {
        & $PgCtlExecutable "stop" "-D" $disposableDataDirectory "-m" "fast" "-t" "30" 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "disposable PostgreSQL cluster stop failed" }
        $clusterStopped = $true
    } catch { if ($null -eq $cleanupFailure) { $cleanupFailure = $_ } }
    if ($clusterStopped) {
        try {
            if (Test-Path -LiteralPath $disposableDataDirectory) { Remove-Item -LiteralPath $disposableDataDirectory -Recurse -Force -ErrorAction Stop }
            if (Test-Path -LiteralPath $disposableDataDirectory) { throw "disposable PostgreSQL data directory remains after cleanup" }
        } catch { if ($null -eq $cleanupFailure) { $cleanupFailure = $_ } }
    }
    if ($null -ne $cleanupFailure) { throw $cleanupFailure }
}
$outputFullPath = [IO.Path]::GetFullPath($EvidencePath)
$outputParent = Split-Path -Parent $outputFullPath
New-Item -ItemType Directory -Path $outputParent -Force | Out-Null
[IO.File]::WriteAllText($outputFullPath, $canonical + "`n", (New-Object Text.UTF8Encoding($false)))
Write-Output $EvidencePath
