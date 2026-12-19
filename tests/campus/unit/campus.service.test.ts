import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';
import type { CampusAdminActor } from '../../../src/modules/campus/services/campus.service';
import type { UserCapability } from '../../../src/shared/security/identity';

const adminActor: CampusAdminActor = { id: 'admin-user', permissions: ['ADMINISTRADOR'] };
import { CampusServiceImpl } from '../../../src/modules/campus/services/impl/campus.service.impl';
import { CampusPlace, CampusService } from '../../../src/modules/campus/models/domain/building';
import {
  buildBuilding,
  buildFaculty,
  buildProgram,
  createInMemoryCampusUnitOfWork,
  InMemoryCampusRepository,
} from '../support/fixtures';

describe('CampusServiceImpl', () => {
  let repository: InMemoryCampusRepository;
  let service: CampusServiceImpl;

  beforeEach(() => {
    repository = new InMemoryCampusRepository();
    service = new CampusServiceImpl(repository, createInMemoryCampusUnitOfWork(repository));
  });

  describe('Catalog Queries (RF-MAP-01, RF-MAP-04, RF-LUG-01, RF-SRV-01, RF-FAC-01, RF-PRO-01)', () => {
    it('retrieves the list of active buildings', async () => {
      const b1 = buildBuilding();
      const b2 = buildBuilding({ id: 'bld-2', code: 'BLQ-B', isActive: false });
      repository.buildings.set(b1.id!, b1);
      repository.buildings.set(b2.id!, b2);

      const result = await service.getBuildings();

      expect(result).toHaveLength(1);
      expect(result[0].code).toBe('BLQ-A');
      expect(result[0].hasSvgGeometry).toBe(true);
    });

    it('identifies map degradation when a building lacks SVG geometry (RF-MAP-05)', async () => {
      const bNoSvg = buildBuilding({ id: 'bld-nosvg', code: 'BLQ-Z', svgElementId: null });
      repository.buildings.set(bNoSvg.id!, bNoSvg);

      const result = await service.getBuildingById('BLQ-Z');

      expect(result.hasSvgGeometry).toBe(false);
    });

    it('finds a building by ID, code, or svgElementId', async () => {
      const b = buildBuilding();
      repository.buildings.set(b.id!, b);

      expect((await service.getBuildingById(b.id!)).name).toBe(b.name);
      expect((await service.getBuildingById(b.code)).name).toBe(b.name);
      expect((await service.getBuildingById(b.svgElementId!)).name).toBe(b.name);
    });

    it('throws 404 when the building exists but is inactive (MC-CAT-RF-03)', async () => {
      const inactive = buildBuilding({ id: 'bld-inactive', code: 'BLQ-INA', isActive: false });
      repository.buildings.set(inactive.id!, inactive);

      await expect(service.getBuildingById(inactive.id!)).rejects.toThrow(ResourceNotFoundException);
    });

    it('throws 404 when the building does not exist', async () => {
      await expect(service.getBuildingById('no-existe')).rejects.toThrow(ResourceNotFoundException);
    });

    it('retrieves physical spaces filtered by building and type (RF-LUG-02, RF-MAP-04)', async () => {
      const p1 = new CampusPlace({
        id: 'p-1',
        buildingId: 'bld-1',
        name: 'Laboratorio de Software',
        floor: 'Piso 2',
        maxPhysicalCapacity: 25,
        type: 'LABORATORIO',
        isActive: true,
      });
      const p2 = new CampusPlace({
        id: 'p-2',
        buildingId: 'bld-1',
        name: 'Aula Magna',
        floor: 'Piso 1',
        maxPhysicalCapacity: 100,
        type: 'AUDITORIO',
        isActive: true,
      });
      repository.places.set(p1.id!, p1);
      repository.places.set(p2.id!, p2);

      const labs = await service.getPlaces({ buildingId: 'bld-1', type: 'LABORATORIO' });
      expect(labs).toHaveLength(1);
      expect(labs[0].name).toBe('Laboratorio de Software');

      const bigPlaces = await service.getPlaces({ minCapacity: 50 });
      expect(bigPlaces).toHaveLength(1);
      expect(bigPlaces[0].name).toBe('Aula Magna');
    });

    it('retrieves campus services with operating hours (RF-SRV-01, RN-012)', async () => {
      const s1 = new CampusService({
        id: 's-1',
        name: 'Cafetería El Bloque',
        serviceType: 'CAFETERIA',
        operatingHours: '07:00 - 18:00',
        phone: '1234567',
        buildingId: 'bld-1',
        isActive: true,
      });
      const s2 = new CampusService({
        id: 's-2',
        name: 'Enfermería Principal',
        serviceType: 'ENFERMERIA',
        operatingHours: '06:00 - 20:00',
        phone: '9876543',
        buildingId: 'bld-1',
        isActive: true,
      });
      repository.services.set(s1.id!, s1);
      repository.services.set(s2.id!, s2);

      const cafeterias = await service.getServices({ serviceType: 'CAFETERIA' });
      expect(cafeterias).toHaveLength(1);
      expect(cafeterias[0].name).toBe('Cafetería El Bloque');
    });

    it('retrieves faculties and academic programs (RF-FAC-01, RF-PRO-01)', async () => {
      const f = buildFaculty();
      const prog = buildProgram();
      repository.faculties.set(f.id!, f);
      repository.programs.set(prog.id!, prog);

      const faculties = await service.getFaculties();
      expect(faculties).toHaveLength(1);
      expect(faculties[0].name).toBe('Ingeniería de Sistemas');

      const programs = await service.getPrograms({ facultyId: 'fac-1' });
      expect(programs).toHaveLength(1);
      expect(programs[0].code).toBe('ESIS');
    });
  });

  describe('Administrative Governance and Business Rules (RF-ADM-02A/B/C, RN-013, RN-020)', () => {
    it('creates a new building and records an audit log', async () => {
      const result = await service.createBuilding(
        {
          code: 'BLQ-NEW',
          name: 'Edificio Nuevo',
          description: 'Aulas de innovación',
          svgElementId: 'ECI-BLQ-NEW',
          floorsCount: 4,
        },
        adminActor,
        '127.0.0.1',
      );

      expect(result.code).toBe('BLQ-NEW');
      expect(repository.auditLogs).toHaveLength(1);
      expect(repository.auditLogs[0].action).toBe('BUILDING_CREATED');
    });

    it('rejects creating a building with duplicate code (409 Conflict)', async () => {
      const existing = buildBuilding({ code: 'BLQ-A' });
      repository.buildings.set(existing.id!, existing);

      await expect(
        service.createBuilding(
          { code: 'BLQ-A', name: 'Edificio Duplicado', floorsCount: 2 },
          adminActor,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('blocks building deactivation when scheduled future events exist (MC-RN-110)', async () => {
      const bld = buildBuilding({ id: 'bld-events', code: 'BLQ-EVT' });
      repository.buildings.set(bld.id!, bld);
      repository.futureEventsPerBuilding.set(bld.id!, 3); // 3 future events

      await expect(
        service.setBuildingStatus(bld.id!, false, adminActor, '127.0.0.1', 'Mantenimiento'),
      ).rejects.toThrow(ConflictException);
    });

    it('allows building deactivation when there are no future events (RN-013)', async () => {
      const bld = buildBuilding({ id: 'bld-free', code: 'BLQ-FREE' });
      repository.buildings.set(bld.id!, bld);
      repository.futureEventsPerBuilding.set(bld.id!, 0);

      const updated = await service.setBuildingStatus(bld.id!, false, adminActor, '127.0.0.1');
      expect(updated.isActive).toBe(false);
      expect(repository.auditLogs[0].action).toBe('BUILDING_STATUS_UPDATED');
    });

    it('rejects creating a classroom with capacity <= 0 (RN-020)', async () => {
      const bld = buildBuilding();
      repository.buildings.set(bld.id!, bld);

      await expect(
        service.createPlace(
          {
            buildingId: bld.id!,
            name: 'Salón Inválido',
            floor: '1',
            maxPhysicalCapacity: 0,
            type: 'AULA',
          },
          adminActor,
          '127.0.0.1',
        ),
      ).rejects.toThrow(BusinessRuleException);
    });

    it('blocks physical space deactivation when active future events exist (MC-RN-110)', async () => {
      const bld = buildBuilding({ id: 'bld-1' });
      const place = new CampusPlace({
        id: 'plc-1',
        buildingId: 'bld-1',
        name: 'Auditorio A',
        floor: 'Piso 1',
        maxPhysicalCapacity: 120,
        type: 'AUDITORIO',
        isActive: true,
      });
      repository.buildings.set(bld.id!, bld);
      repository.places.set(place.id!, place);
      repository.futureEventsPerPlace.set('bld-1:auditorio a', 2);

      await expect(
        service.setPlaceStatus(place.id!, false, adminActor, '127.0.0.1'),
      ).rejects.toThrow(ConflictException);
    });

    it('manages the campus services lifecycle (create, update, delete)', async () => {
      const bld = buildBuilding();
      repository.buildings.set(bld.id!, bld);

      // Create
      const created = await service.createService(
        {
          name: 'Fotocopiadora Bloque A',
          serviceType: 'FOTOCOPIAS',
          operatingHours: '08:00 - 17:00',
          buildingId: bld.id!,
        },
        adminActor,
        '127.0.0.1',
      );
      expect(created.name).toBe('Fotocopiadora Bloque A');

      // Update
      const updated = await service.updateService(
        created.id!,
        { operatingHours: '07:30 - 18:30' },
        adminActor,
        '127.0.0.1',
      );
      expect(updated.operatingHours).toBe('07:30 - 18:30');

      // Delete
      await service.deleteService(created.id!, adminActor, '127.0.0.1');
      expect(await service.getServices()).toHaveLength(0);
    });

    it.each<[string, unknown]>([
      ['omitted actor (undefined)', undefined],
      ['null actor', null],
      ['plain text ID (bypass)', 'admin-user'],
      ['actor without capabilities', { id: 'non-admin', permissions: [] }],
      ['PUBLICADOR only', { id: 'pub', permissions: ['PUBLICADOR'] }],
      ['APROBADOR only', { id: 'app', permissions: ['APROBADOR'] }],
      ['PUBLICADOR + APROBADOR', { id: 'both', permissions: ['PUBLICADOR', 'APROBADOR'] }],
      ['actor with empty id despite ADMINISTRADOR', { id: ' ', permissions: ['ADMINISTRADOR'] }],
    ])('rejects physical catalog mutations at service layer for %s without querying or mutating repository', async (_label, invalidActor) => {
      const spies = [
        vi.spyOn(repository, 'findBuildingByIdOrCode'),
        vi.spyOn(repository, 'countFutureEventsInBuilding'),
        vi.spyOn(repository, 'createBuilding'),
        vi.spyOn(repository, 'updateBuilding'),
        vi.spyOn(repository, 'updateBuildingStatus'),
        vi.spyOn(repository, 'createPlace'),
        vi.spyOn(repository, 'findPlaceById'),
        vi.spyOn(repository, 'countFutureEventsInPlace'),
        vi.spyOn(repository, 'updatePlace'),
        vi.spyOn(repository, 'updatePlaceStatus'),
        vi.spyOn(repository, 'createService'),
        vi.spyOn(repository, 'findServiceById'),
        vi.spyOn(repository, 'updateService'),
        vi.spyOn(repository, 'deleteService'),
        vi.spyOn(repository, 'findSportsFacilityById'),
        vi.spyOn(repository, 'findSportsFacilityByCodeOrSvgId'),
        vi.spyOn(repository, 'createSportsFacility'),
        vi.spyOn(repository, 'updateSportsFacility'),
        vi.spyOn(repository, 'logAudit'),
      ];
      const actor = invalidActor as unknown as CampusAdminActor;

      await expect(
        service.createBuilding({ code: 'BLQ-NA', name: 'Bloque No Admin', floorsCount: 1 }, actor, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);
      await expect(service.updateBuilding('bld-1', { name: 'Cambio' }, actor, '127.0.0.1')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.setBuildingStatus('bld-1', false, actor, '127.0.0.1')).rejects.toThrow(ForbiddenException);
      await expect(
        service.createPlace(
          { buildingId: 'bld-1', name: 'Aula X', floor: '1', maxPhysicalCapacity: 20, type: 'AULA' },
          actor,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(service.updatePlace('plc-1', { name: 'Cambio' }, actor, '127.0.0.1')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.setPlaceStatus('plc-1', false, actor, '127.0.0.1')).rejects.toThrow(ForbiddenException);
      await expect(
        service.createService(
          { buildingId: 'bld-1', name: 'Srv', serviceType: 'CAFETERIA' },
          actor,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(service.updateService('srv-1', { name: 'Srv2' }, actor, '127.0.0.1')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.deleteService('srv-1', actor, '127.0.0.1')).rejects.toThrow(ForbiddenException);
      await expect(
        service.createSportsFacility(
          { code: 'SPR-NA', name: 'Cancha No Admin', sportTypes: ['Tenis'] },
          actor,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.updateSportsFacility('spr-1', { name: 'Cambio' }, actor, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      expect(repository.auditLogs).toHaveLength(0);
    });

    it('creates and updates sports facilities with audit logging and duplicate prevention (MC-MAP-RF-05)', async () => {
      const created = await service.createSportsFacility(
        {
          code: 'TEN-01',
          name: 'Cancha de Tenis Norte',
          sportTypes: ['Tenis'],
          latitude: 4.7832,
          longitude: -74.0459,
        },
        adminActor,
        '127.0.0.1',
      );
      expect(created.code).toBe('TEN-01');
      expect(created.svgElementId).toBe('ECI-TEN-01');
      expect(repository.auditLogs[0]).toMatchObject({
        action: 'SPORTS_FACILITY_CREATED',
        targetEntity: 'SportsFacility',
      });

      await expect(
        service.createSportsFacility(
          { code: 'TEN-01', name: 'Duplicada', sportTypes: ['Tenis'] },
          adminActor,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ConflictException);

      const updated = await service.updateSportsFacility(
        created.id!,
        { name: 'Cancha de Tenis Principal', isActive: false },
        adminActor,
        '127.0.0.1',
      );
      expect(updated.name).toBe('Cancha de Tenis Principal');
      expect(updated.isActive).toBe(false);
      expect(repository.auditLogs[1]).toMatchObject({
        action: 'SPORTS_FACILITY_UPDATED',
        targetEntity: 'SportsFacility',
        targetId: created.id,
      });

      await expect(
        service.updateSportsFacility('no-existe', { name: 'X' }, adminActor, '127.0.0.1'),
      ).rejects.toThrow(ResourceNotFoundException);
    });

    it('rolls back sports facility creation or update if audit logging fails (UoW atomicity)', async () => {
      const existing = await service.createSportsFacility(
        {
          code: 'TEN-AT',
          name: 'Cancha Tenis Original',
          sportTypes: ['Tenis'],
          latitude: 4.783,
          longitude: -74.045,
        },
        adminActor,
        '127.0.0.1',
      );
      const baselineAuditCount = repository.auditLogs.length;

      const auditSpy = vi
        .spyOn(repository, 'logAudit')
        .mockRejectedValue(new Error('Simulated AuditLog failure'));

      try {
        await expect(
          service.createSportsFacility(
            { code: 'TEN-ROLL', name: 'No Debe Persistir', sportTypes: ['Tenis'] },
            adminActor,
            '127.0.0.1',
          ),
        ).rejects.toThrow('Simulated AuditLog failure');

        expect(repository.sports.size).toBe(1);
        expect(
          [...repository.sports.values()].some((s) => s.code === 'TEN-ROLL'),
        ).toBe(false);

        await expect(
          service.updateSportsFacility(
            existing.id!,
            { name: 'Cambio Fallido', latitude: null, longitude: null, isActive: false },
            adminActor,
            '127.0.0.1',
          ),
        ).rejects.toThrow('Simulated AuditLog failure');

        expect(repository.sports.get(existing.id!)).toMatchObject({
          name: 'Cancha Tenis Original',
          latitude: 4.783,
          longitude: -74.045,
          isActive: true,
        });
        expect(repository.auditLogs).toHaveLength(baselineAuditCount);
      } finally {
        auditSpy.mockRestore();
      }
    });

    it('requires IUnitOfWork for atomic building, place, service, and sports operations', async () => {
      const bld = buildBuilding({ id: 'bld-no-uow', code: 'BLQ-NOUOW' });
      const plc = new CampusPlace({
        id: 'plc-no-uow',
        buildingId: bld.id!,
        name: 'Aula NoUoW',
        floor: '1',
        maxPhysicalCapacity: 20,
        type: 'AULA',
        isActive: true,
      });
      repository.buildings.set(bld.id!, bld);
      repository.places.set(plc.id!, plc);
      const bareService = new CampusServiceImpl(repository);
      await expect(
        bareService.createBuilding({ code: 'NO-UOW-B', name: 'Sin UoW', floorsCount: 1 }, adminActor, '127.0.0.1'),
      ).rejects.toThrow('IUnitOfWork is required');
      await expect(bareService.setBuildingStatus(bld.id!, false, adminActor, '127.0.0.1')).rejects.toThrow(
        'IUnitOfWork is required',
      );
      await expect(bareService.setPlaceStatus(plc.id!, false, adminActor, '127.0.0.1')).rejects.toThrow(
        'IUnitOfWork is required',
      );
      await expect(
        bareService.createService(
          { name: 'Sin UoW Srv', serviceType: 'CAFETERIA', buildingId: bld.id! },
          adminActor,
          '127.0.0.1',
        ),
      ).rejects.toThrow('IUnitOfWork is required');
      await expect(
        bareService.createSportsFacility(
          { code: 'NO-UOW', name: 'Sin UoW', sportTypes: ['Fútbol'] },
          adminActor,
          '127.0.0.1',
        ),
      ).rejects.toThrow('IUnitOfWork is required');
    });

    it('allows administrative service operations when actor has ADMINISTRADOR capability', async () => {
      const actor = { id: 'admin-cap', permissions: ['ADMINISTRADOR'] as UserCapability[] };
      const created = await service.createBuilding(
        { code: 'BLQ-CAP', name: 'Bloque Capacidad', floorsCount: 2 },
        actor,
        '127.0.0.1',
      );
      expect(created.code).toBe('BLQ-CAP');
      expect(repository.auditLogs[0]?.actorId).toBe('admin-cap');
    });
  });
});
