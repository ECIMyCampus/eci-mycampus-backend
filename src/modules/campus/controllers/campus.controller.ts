import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendWithPublicEtag } from '../../../shared/http/etag';
import type { CampusMapper } from '../mappers/campus.mapper';
import type {
  BuildingParamsDTO,
  PlacesQueryDTO,
  ProgramsQueryDTO,
  ServicesQueryDTO,
} from '../models/dto/request/campus.request.dto';
import type { ICampusService } from '../services/campus.service';

export class CampusController {
  constructor(
    private readonly campusService: ICampusService,
    private readonly mapper: CampusMapper,
  ) {}

  getBuildings = async (request: FastifyRequest, reply: FastifyReply) => {
    const buildings = await this.campusService.getBuildings();
    return sendWithPublicEtag(
      request,
      reply,
      buildings.map((b) => this.mapper.toBuildingResponse(b)),
    );
  };

  getBuildingById = async (
    request: FastifyRequest<{ Params: BuildingParamsDTO }>,
    reply: FastifyReply,
  ) => {
    const building = await this.campusService.getBuildingById(request.params.id);
    return sendWithPublicEtag(request, reply, this.mapper.toBuildingResponse(building));
  };

  getPlaces = async (
    request: FastifyRequest<{ Querystring: PlacesQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const places = await this.campusService.getPlaces(request.query);
    return sendWithPublicEtag(
      request,
      reply,
      places.map((p) => this.mapper.toPlaceResponse(p)),
    );
  };

  getServices = async (
    request: FastifyRequest<{ Querystring: ServicesQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const services = await this.campusService.getServices(request.query);
    return sendWithPublicEtag(
      request,
      reply,
      services.map((s) => this.mapper.toServiceResponse(s)),
    );
  };

  getFaculties = async (request: FastifyRequest, reply: FastifyReply) => {
    const faculties = await this.campusService.getFaculties();
    return sendWithPublicEtag(
      request,
      reply,
      faculties.map((f) => this.mapper.toFacultyResponse(f)),
    );
  };

  getPrograms = async (
    request: FastifyRequest<{ Querystring: ProgramsQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const programs = await this.campusService.getPrograms(request.query);
    return sendWithPublicEtag(
      request,
      reply,
      programs.map((p) => this.mapper.toProgramResponse(p)),
    );
  };

  getSportsFacilities = async (request: FastifyRequest, reply: FastifyReply) => {
    const facilities = await this.campusService.getSportsFacilities();
    return sendWithPublicEtag(
      request,
      reply,
      facilities.map((s) => this.mapper.toSportsResponse(s)),
    );
  };
}
