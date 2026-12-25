use sea_orm_migration::prelude::*;

mod m20241029_000001_init;
mod m20260403_000002_scope_network_config_unique;
mod m20260421_000003_add_network_config_source;
mod m20260514_000004_rename_web_config_source;
mod m20260619_000005_managed_config_revisions;
mod m20260920_000007_device_registry;
mod m20260920_000009_central_network_intent;

mod m20261001_000010_member_ip_allocation;
mod m20261008_000011_local_config_snapshots;
mod m20261014_000012_central_local_delivery;
mod m20261026_000013_drop_local_config_snapshots;
mod m20261102_000014_mesh_core_sync;
mod m20261103_000015_mesh_networks;
mod m20261104_000016_mesh_network_acl;
mod m20261225_000017_mesh_member_removals;

pub struct Migrator;

#[async_trait::async_trait]
impl MigratorTrait for Migrator {
    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        vec![
            Box::new(m20241029_000001_init::Migration),
            Box::new(m20260403_000002_scope_network_config_unique::Migration),
            Box::new(m20260421_000003_add_network_config_source::Migration),
            Box::new(m20260514_000004_rename_web_config_source::Migration),
            Box::new(m20260619_000005_managed_config_revisions::Migration),
            Box::new(m20260920_000007_device_registry::Migration),
            Box::new(m20260920_000009_central_network_intent::Migration),
            Box::new(m20261001_000010_member_ip_allocation::Migration),
            Box::new(m20261008_000011_local_config_snapshots::Migration),
            Box::new(m20261014_000012_central_local_delivery::Migration),
            Box::new(m20261026_000013_drop_local_config_snapshots::Migration),
            Box::new(m20261102_000014_mesh_core_sync::Migration),
            Box::new(m20261103_000015_mesh_networks::Migration),
            Box::new(m20261104_000016_mesh_network_acl::Migration),
            Box::new(m20261225_000017_mesh_member_removals::Migration),
        ]
    }
}
