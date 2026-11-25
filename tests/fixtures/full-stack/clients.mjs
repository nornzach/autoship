import { createClient as clickhouse } from '@clickhouse/client';
import { Kafka, logLevel } from 'kafkajs';
import mysql from 'mysql2/promise';
import { createClient as redis } from 'redis';

export const db = mysql.createPool('mysql://fixture:test-only@mysql:3306/fixture');
export const cache = redis({ url: 'redis://redis:6379' });
export const analytics = clickhouse({ url: 'http://clickhouse:8123', username: 'fixture', password: 'test-only', database: 'fixture' });
export const broker = new Kafka({ brokers: ['redpanda:9092'], logLevel: logLevel.WARN });
export const topic = 'orders';
