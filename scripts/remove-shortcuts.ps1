[CmdletBinding()]
param()
$locations = @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("Programs"))
foreach ($location in $locations) {
    $shortcutPath = Join-Path $location "Agent Personal Controller.lnk"
    if (Test-Path $shortcutPath) { Remove-Item $shortcutPath -Force; Write-Host "Removed $shortcutPath" }
}
