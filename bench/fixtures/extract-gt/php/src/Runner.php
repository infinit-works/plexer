<?php
namespace App;
require_once __DIR__ . '/Boot.php';
function runPipeline(CacheDriver $driver, array $items): bool {
    // DecoyCache->put("ignored")
    CacheBuilder::create()->withTtl(60)->build()->put("fluent");
    $fn = fn($x) => bootHelper($x);
    $fn("boot");
    return $driver->put("cha");
}
