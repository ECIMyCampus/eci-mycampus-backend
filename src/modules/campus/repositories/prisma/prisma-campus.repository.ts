import { Prisma, type PrismaClient } from '@prisma/client';
import { getAuditCorrelationFields } from '../../../../shared/persistence/prisma-audit-correlation';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import { ConflictException } from '../../../../shared/errors/app.exception';
import { unwrapTransactionClient } from '../../../../shared/persistence/prisma-transaction';
import { CampusEntityMapper } from '../../mappers/campus-entity.mapper';
import {
  Building,
  type BuildingProps,
  CampusPlace,
  type CampusPlaceProps,
  CampusService,
  type CampusServiceProps,
} from '../../models/domain/building';
import type { Faculty } from '../../models/domain/faculty';
import type { SportsFacility, SportsFacilityProps } from '../../models/domain/sports';
import type { AcademicProgram } from '../../models/domain/program';
import type {
  CampusAuditEntry,
  ICampusRepository,
  PlacesFilter,
  ProgramsFilter,
  ServicesFilter,
} from '../campus.repository';

export class PrismaCampusRepository implements ICampusRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: CampusEntityMapper,
  ) {}

  // ---------------------------------------------------------------------------
  // Buildings
  // ---------------------------------------------------------------------------

  async findActiveBuildings(): Promise<Building[]> {
    const entities = await this.prisma.building.findMany({
      where: { isActive: true },
      include: {
        places: { where: { isActive: true } },
        services: { where: { isActive: true } },
      },
      orderBy: { code: 'asc' },
    });

    return entities.map((b) => this.entityMapper.toBuildingDomain(b));
  }

  async findAllBuildings(): Promise<Building[]> {
    const entities = await this.prisma.building.findMany({
      include: {
        places: true,
        services: true,
      },
      orderBy: { code: 'asc' },
    });

    return entities.map((b) => this.entityMapper.toBuildingDomain(b));
  }

  async findBuildingByIdOrCode(identifier: string, options?: { activeOnly?: boolean }): Promise<Building | null> {
    const entity = await this.prisma.building.findFirst({
      where: {
        ...(options?.activeOnly ? { isActive: true } : {}),
        OR: [{ id: identifier }, { code: identifier }, { svgElementId: identifier }],
      },
      include: {
        places: true,
        services: true,
      },
    });

    return entity ? this.entityMapper.toBuildingDomain(entity) : null;
  }

  async createBuilding(building: Building, tx?: TransactionContext): Promise<Building> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const created = await db.building.create({
      data: {
        code: building.code,
        name: building.name,
        description: building.description,
        svgElementId: building.svgElementId,
        imageUrl: building.imageUrl,
        floorsCount: building.floorsCount,
        academicInfo: building.academicInfo,
        latitude: building.latitude,
        longitude: building.longitude,
        isActive: building.isActive,
      },
      include: {
        places: true,
        services: true,
      },
    });

    return this.entityMapper.toBuildingDomain(created);
  }

  async updateBuilding(id: string, data: Partial<BuildingProps>, tx?: TransactionContext): Promise<Building> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const updated = await db.building.update({
      where: { id },
      data: {
        code: data.code,
        name: data.name,
        description: data.description,
        svgElementId: data.svgElementId,
        imageUrl: data.imageUrl,
        floorsCount: data.floorsCount,
        academicInfo: data.academicInfo,
        latitude: data.latitude,
        longitude: data.longitude,
        isActive: data.isActive,
      },
      include: {
        places: true,
        services: true,
      },
    });

    return this.entityMapper.toBuildingDomain(updated);
  }

  async updateBuildingStatus(id: string, isActive: boolean, tx?: TransactionContext): Promise<Building> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const updated = await db.building.update({
      where: { id },
      data: { isActive },
      include: {
        places: true,
        services: true,
      },
    });

    return this.entityMapper.toBuildingDomain(updated);
  }

  async lockBuildingForUpdate(buildingId: string, tx: TransactionContext): Promise<void> {
    const db = unwrapTransactionClient<Prisma.TransactionClient>(tx);
    await db.$executeRaw`
      SELECT 1
      FROM "campus_schema"."buildings"
      WHERE "id" = ${buildingId}
      FOR UPDATE
    `;
  }

  async countFutureEventsInBuilding(buildingId: string, tx?: TransactionContext): Promise<number> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    return db.event.count({
      where: {
        buildingId,
        status: { in: ['PUBLICADO', 'PENDIENTE_APROBACION'] },
        startTime: { gt: new Date() },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Places / Classrooms
  // ---------------------------------------------------------------------------

  async findActivePlaces(filter?: PlacesFilter): Promise<CampusPlace[]> {
    const where: Prisma.CampusPlaceWhereInput = {
      isActive: true,
    };

    if (filter?.buildingId) {
      where.buildingId = filter.buildingId;
    }
    if (filter?.type) {
      where.type = filter.type;
    }
    if (filter?.minCapacity) {
      where.maxPhysicalCapacity = { gte: filter.minCapacity };
    }

    const entities = await this.prisma.campusPlace.findMany({
      where,
      orderBy: [{ floor: 'asc' }, { name: 'asc' }],
    });

    return entities.map((p) => this.entityMapper.toPlaceDomain(p));
  }

  async findPlaceById(id: string): Promise<CampusPlace | null> {
    const entity = await this.prisma.campusPlace.findUnique({
      where: { id },
    });

    return entity ? this.entityMapper.toPlaceDomain(entity) : null;
  }

  async createPlace(place: CampusPlace, tx?: TransactionContext): Promise<CampusPlace> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const created = await db.campusPlace.create({
      data: {
        buildingId: place.buildingId,
        name: place.name,
        floor: place.floor,
        maxPhysicalCapacity: place.maxPhysicalCapacity,
        type: place.type,
        isActive: place.isActive,
      },
    });

    return this.entityMapper.toPlaceDomain(created);
  }

  async updatePlace(id: string, data: Partial<CampusPlaceProps>, tx?: TransactionContext): Promise<CampusPlace> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const updated = await db.campusPlace.update({
      where: { id },
      data: {
        name: data.name,
        floor: data.floor,
        maxPhysicalCapacity: data.maxPhysicalCapacity,
        type: data.type,
        isActive: data.isActive,
      },
    });

    return this.entityMapper.toPlaceDomain(updated);
  }

  async updatePlaceStatus(id: string, isActive: boolean, tx?: TransactionContext): Promise<CampusPlace> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const updated = await db.campusPlace.update({
      where: { id },
      data: { isActive },
    });

    return this.entityMapper.toPlaceDomain(updated);
  }

  async lockPlaceForUpdate(placeId: string, tx: TransactionContext): Promise<void> {
    const db = unwrapTransactionClient<Prisma.TransactionClient>(tx);
    await db.$executeRaw`
      SELECT 1
      FROM "campus_schema"."campus_places"
      WHERE "id" = ${placeId}
      FOR UPDATE
    `;
  }

  async countFutureEventsInPlace(buildingId: string, placeName: string, tx?: TransactionContext): Promise<number> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    return db.event.count({
      where: {
        buildingId,
        specificLocation: { equals: placeName, mode: 'insensitive' },
        status: { in: ['PUBLICADO', 'PENDIENTE_APROBACION'] },
        startTime: { gt: new Date() },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Services
  // ---------------------------------------------------------------------------

  async findActiveServices(filter?: ServicesFilter): Promise<CampusService[]> {
    const where: Prisma.CampusServiceWhereInput = {
      isActive: true,
    };

    if (filter?.serviceType) {
      where.serviceType = filter.serviceType;
    }
    if (filter?.buildingId) {
      where.buildingId = filter.buildingId;
    }

    const entities = await this.prisma.campusService.findMany({
      where,
      include: {
        building: { select: { name: true } },
      },
      orderBy: { name: 'asc' },
    });

    return entities.map((s) => {
      const domain = this.entityMapper.toServiceDomain(s);
      return new CampusService({
        ...domain,
        buildingName: s.building?.name,
      });
    });
  }

  async findServiceById(id: string): Promise<CampusService | null> {
    const entity = await this.prisma.campusService.findUnique({
      where: { id },
      include: {
        building: { select: { name: true } },
      },
    });

    if (!entity) return null;

    const domain = this.entityMapper.toServiceDomain(entity);
    return new CampusService({
      ...domain,
      buildingName: entity.building?.name,
    });
  }

  async createService(service: CampusService, tx?: TransactionContext): Promise<CampusService> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const created = await db.campusService.create({
      data: {
        name: service.name,
        serviceType: service.serviceType,
        operatingHours: service.operatingHours,
        phone: service.phone,
        buildingId: service.buildingId,
        isActive: service.isActive,
      },
      include: {
        building: { select: { name: true } },
      },
    });

    const domain = this.entityMapper.toServiceDomain(created);
    return new CampusService({
      ...domain,
      buildingName: created.building?.name,
    });
  }

  async updateService(id: string, data: Partial<CampusServiceProps>, tx?: TransactionContext): Promise<CampusService> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const updated = await db.campusService.update({
      where: { id },
      data: {
        name: data.name,
        serviceType: data.serviceType,
        operatingHours: data.operatingHours,
        phone: data.phone,
        buildingId: data.buildingId,
        isActive: data.isActive,
      },
      include: {
        building: { select: { name: true } },
      },
    });

    const domain = this.entityMapper.toServiceDomain(updated);
    return new CampusService({
      ...domain,
      buildingName: updated.building?.name,
    });
  }

  async deleteService(id: string, tx?: TransactionContext): Promise<void> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    await db.campusService.delete({
      where: { id },
    });
  }

  // ---------------------------------------------------------------------------
  // Faculties, Sports Facilities, and Programs
  // ---------------------------------------------------------------------------

  async findActiveFaculties(): Promise<Faculty[]> {
    const entities = await this.prisma.faculty.findMany({
      where: { isActive: true },
      include: {
        programs: { where: { isActive: true } },
      },
      orderBy: { name: 'asc' },
    });

    return entities.map((f) => this.entityMapper.toFacultyDomain(f));
  }

  async findFacultyById(id: string): Promise<Faculty | null> {
    const entity = await this.prisma.faculty.findUnique({
      where: { id },
    });

    return entity ? this.entityMapper.toFacultyDomain(entity) : null;
  }

  async findActiveSportsFacilities(): Promise<SportsFacility[]> {
    const entities = await this.prisma.sportsFacility.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });

    return entities.map((s) => this.entityMapper.toSportsDomain(s));
  }

  async findSportsFacilityById(
    id: string,
    tx?: TransactionContext,
  ): Promise<SportsFacility | null> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const entity = await db.sportsFacility.findUnique({
      where: { id },
    });

    return entity ? this.entityMapper.toSportsDomain(entity) : null;
  }

  async findSportsFacilityByCodeOrSvgId(
    code: string,
    svgElementId: string,
    excludeId?: string,
    tx?: TransactionContext,
  ): Promise<SportsFacility | null> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const entity = await db.sportsFacility.findFirst({
      where: {
        OR: [{ code }, { svgElementId }],
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });

    return entity ? this.entityMapper.toSportsDomain(entity) : null;
  }

  async createSportsFacility(
    facility: SportsFacility,
    tx?: TransactionContext,
  ): Promise<SportsFacility> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    try {
      const created = await db.sportsFacility.create({
        data: {
          code: facility.code,
          name: facility.name,
          sportTypes: facility.sportTypes,
          svgElementId: facility.svgElementId,
          latitude: facility.latitude,
          longitude: facility.longitude,
          isActive: facility.isActive,
        },
      });

      return this.entityMapper.toSportsDomain(created);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(
          `Ya existe un escenario deportivo con código '${facility.code}' o identificador SVG '${facility.svgElementId}'.`,
        );
      }
      throw error;
    }
  }

  async updateSportsFacility(
    id: string,
    data: Partial<SportsFacilityProps>,
    tx?: TransactionContext,
  ): Promise<SportsFacility> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    try {
      const updated = await db.sportsFacility.update({
        where: { id },
        data: {
          code: data.code,
          name: data.name,
          sportTypes: data.sportTypes,
          svgElementId: data.svgElementId,
          latitude: data.latitude,
          longitude: data.longitude,
          isActive: data.isActive,
        },
      });

      return this.entityMapper.toSportsDomain(updated);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(
          'Ya existe otro escenario deportivo con el código o identificador SVG indicado.',
        );
      }
      throw error;
    }
  }

  async findAcademicPrograms(filter?: ProgramsFilter): Promise<AcademicProgram[]> {
    const activeOnly = filter?.activeOnly ?? true;
    const where: Prisma.AcademicProgramWhereInput = {
      ...(activeOnly ? { isActive: true } : {}),
    };

    if (filter?.facultyId) {
      where.facultyId = filter.facultyId;
    }
    if (filter?.degreeLevel) {
      where.degreeLevel = filter.degreeLevel;
    }

    const entities = await this.prisma.academicProgram.findMany({
      where,
      include: {
        faculty: { select: { name: true, hexColor: true } },
      },
      orderBy: { name: 'asc' },
    });

    return entities.map((p) => this.entityMapper.toProgramDomain(p));
  }

  // ---------------------------------------------------------------------------
  // Audit
  // ---------------------------------------------------------------------------

  async logAudit(entry: CampusAuditEntry, tx?: TransactionContext): Promise<void> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    await db.auditLog.create({
      data: {
        actorId: entry.actorId,
        action: entry.action,
        targetEntity: entry.targetEntity,
        targetId: entry.targetId,
        payload: entry.payload as Prisma.InputJsonValue,
        ipAddress: entry.ipAddress,
        ...getAuditCorrelationFields(),
      },
    });
  }
}
