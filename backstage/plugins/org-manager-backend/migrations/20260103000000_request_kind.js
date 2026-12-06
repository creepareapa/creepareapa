// @ts-check

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  // team requests are decided by the parent's lead, profession requests by an org admin
  await knex.schema.alterTable('group_requests', table => {
    table.string('kind').notNullable().defaultTo('team');
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.alterTable('group_requests', table => {
    table.dropColumn('kind');
  });
};
