use sea_orm_migration::prelude::*;

pub struct Migration;

impl MigrationName for Migration {
    fn name(&self) -> &str {
        "m20261225_000017_mesh_member_removals"
    }
}

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .get_connection()
            .execute_unprepared(
                "-- Members removed from a network while their device is
                -- offline: the device's network configuration is deleted
                -- once when it next connects.
                CREATE TABLE mesh_remove_replays (
                    user_id INTEGER NOT NULL,
                    device_id TEXT NOT NULL,
                    instance_id TEXT NOT NULL,
                    create_time TEXT NOT NULL,
                    PRIMARY KEY (user_id, device_id, instance_id),
                    FOREIGN KEY (user_id, device_id)
                        REFERENCES devices(user_id, machine_id)
                        ON DELETE CASCADE ON UPDATE CASCADE
                );",
            )
            .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .get_connection()
            .execute_unprepared("DROP TABLE mesh_remove_replays;")
            .await?;
        Ok(())
    }
}
